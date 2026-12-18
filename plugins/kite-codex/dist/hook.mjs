// src/alerts.ts
import { createHmac, randomBytes } from "node:crypto";
import { link, lstat as lstat2, mkdir, readFile as readFile3, readdir, realpath, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute as isAbsolute2, join as join5, resolve, sep as sep2 } from "node:path";
import { fileURLToPath } from "node:url";

// ../kite/hooks/paths.ts
var WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
function isWindowsPath(path) {
  return WINDOWS_ROOT.test(path);
}
function isAbsolutePath(path) {
  return path.startsWith("/") || isWindowsPath(path);
}
function normalizePath(p, windows = true) {
  const volume = windows ? WINDOWS_ROOT.exec(p)?.[0] : void 0;
  const root = volume ? volume.replace(/\\/g, "/") : p.startsWith("/") ? "/" : "";
  if (volume) p = p.slice(volume.length).replace(/\\/g, "/");
  const parts = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  if (root && !root.endsWith("/") && parts.length) return root + "/" + parts.join("/");
  return root + parts.join("/") || ".";
}
function resolvePath(p, cwd, home) {
  let s = p.trim();
  const windows = isWindowsPath(cwd) || isWindowsPath(home);
  if (windows) s = s.replace(/\\/g, "/");
  if (s === "~") s = home;
  else if (s.startsWith("~/")) s = home + s.slice(1);
  else if (s === "$HOME" || s === "${HOME}") s = home;
  else if (s.startsWith("$HOME/")) s = home + s.slice(5);
  else if (s.startsWith("${HOME}/")) s = home + s.slice(7);
  if (s.startsWith("file://")) {
    s = s.slice(7);
    if (windows) {
      if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
      else if (!isWindowsPath(s) && !s.startsWith("/")) s = "//" + s;
    }
  }
  if (!s.startsWith("/") && !(windows && isWindowsPath(s))) s = (cwd.endsWith("/") ? cwd : cwd + "/") + s;
  return normalizePath(s, windows);
}
function displayPath(abs, home) {
  if (!home || home === "/") return abs;
  if (isWindowsPath(home)) {
    home = normalizePath(home).replace(/\/$/, "");
    abs = normalizePath(abs);
    if (isUnder(abs, home)) return "~" + abs.slice(home.length);
  }
  if (abs === home) return "~";
  if (abs.startsWith(home + "/")) return "~" + abs.slice(home.length);
  return abs;
}
function isUnder(p, dir) {
  if (!dir) return false;
  if (isWindowsPath(dir)) {
    if (!isWindowsPath(p)) return false;
    p = normalizePath(p).toLowerCase();
    dir = normalizePath(dir).toLowerCase();
  }
  if (dir === "/") return p.startsWith("/");
  return p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");
}

// ../kite/hooks/model.ts
var LEVEL_RANK = { ordinary: 0, private: 1, high: 2 };
function isHeldNote(item) {
  return item.source === "shared" && item.depth === "subject";
}

// ../kite/hooks/policy.ts
function loadPolicy(defaults, legacyRules, userJson) {
  const base = withLegacyLexicons(defaults, legacyRules);
  if (userJson === void 0) return { policy: base, errors: [] };
  const errors = overrideErrors(userJson, base);
  if (errors.length) return { policy: base, errors };
  const override = userJson;
  const classes2 = { ...base.classes };
  for (const [name, edit] of Object.entries(override.classes ?? {})) {
    if (Object.hasOwn(classes2, name)) classes2[name] = editClass(classes2[name], edit);
    else classes2[name] = {
      tier: edit.tier,
      alert: edit.alert ?? false,
      talkOnly: edit.talkOnly ?? false,
      words: edit.words,
      context: edit.context ?? [],
      except: edit.except ?? []
    };
  }
  return {
    policy: {
      ...base,
      classes: classes2,
      rules: {
        read: [...override.rules?.read ?? [], ...base.rules.read],
        write: [...override.rules?.write ?? [], ...base.rules.write]
      },
      places: { trusted: edited(base.places.trusted, override.places?.trusted ?? []) },
      alerts: { ...base.alerts, ...override.alerts }
    },
    errors
  };
}
function loadPolicyBytes(defaults, legacyRules, bytes) {
  if (bytes == null) return loadPolicy(defaults, legacyRules, bytes);
  const text2 = new TextDecoder().decode(bytes);
  const back = new TextEncoder().encode(text2);
  let json = null;
  if (back.length === bytes.length && back.every((byte, i) => byte === bytes[i])) {
    try {
      json = JSON.parse(text2);
    } catch {
    }
  }
  return loadPolicy(defaults, legacyRules, json);
}
function withLegacyLexicons(policy, legacyRules) {
  if (!isRecord(legacyRules)) return policy;
  let classes2;
  for (const [name, cls] of Object.entries(policy.classes)) {
    if (name === "secret") continue;
    const words2 = stringsAt(legacyRules.itemLexicons, name);
    const except = stringsAt(legacyRules.itemLexiconExceptions, name);
    if (!words2 && !except) continue;
    classes2 ??= { ...policy.classes };
    classes2[name] = editClass(cls, { words: words2, except });
  }
  return classes2 ? { ...policy, classes: classes2 } : policy;
}
function levelOf(cls) {
  if (cls.alert) return "high";
  return cls.tier === "never" || cls.tier === "ask" ? "private" : "ordinary";
}
function isTrusted(host, policy) {
  const name = host.toLowerCase().replace(/\.$/, "");
  return policy.places.trusted.some((entry) => {
    const trusted = entry.toLowerCase();
    return trusted.startsWith("*.") ? name.endsWith(trusted.slice(1)) : name === trusted;
  });
}
function sendAlerts(level, policy) {
  const floor = policy.alerts.send;
  return floor === "any" || LEVEL_RANK[level] >= LEVEL_RANK[floor];
}
function kiteHomeFrom(configured, home) {
  if (!configured) return `${home}/.local/share/kite`;
  const windows = isWindowsPath(home);
  const dir = configured === "~" ? home : configured.startsWith("~/") ? home + configured.slice(1) : configured;
  if (windows ? !isWindowsPath(dir) : !dir.startsWith("/")) return void 0;
  const trimmed = dir.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  return trimmed === "" || /^[A-Za-z]:$/.test(trimmed) ? dir : trimmed;
}
function editClass(previous, { words: words2, context, except, ...settings }) {
  const out = { ...previous, ...settings };
  if (words2 !== void 0) out.words = edited(previous.words ?? [], words2);
  if (context !== void 0) out.context = edited(previous.context ?? [], context);
  if (except !== void 0) out.except = edited(previous.except ?? [], except);
  return out;
}
function edited(list2, edits) {
  const out = new Set(list2);
  for (const edit of edits) {
    if (edit.startsWith("!")) out.delete(edit.slice(1));
    else out.add(edit);
  }
  return [...out];
}
function stringsAt(lists, name) {
  const value = isRecord(lists) && Object.hasOwn(lists, name) ? lists[name] : void 0;
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : void 0;
}
var RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
var CLASS_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
var TERM = /^\s*(?!!)\S/;
var TERM_EDIT = /^!?\s*[^\s!]/;
var LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
var UNPAIRED = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
var HOST = new RegExp(`^(?:${LABEL}(?:\\.${LABEL})*|\\*\\.${LABEL}(?:\\.${LABEL})+)$`);
function overrideErrors(json, base) {
  const errors = /* @__PURE__ */ new Set();
  if (!isRecord(json)) return ["$"];
  const known = /* @__PURE__ */ new Set([...Object.keys(base.classes), ...Object.keys(isRecord(json.classes) ? json.classes : {})]);
  const ids = /* @__PURE__ */ new Set();
  const id = (value, path, errors2) => {
    if (typeof value !== "string" || !RULE_ID.test(value) || value.startsWith("kite.") || ids.has(value)) errors2.add(path);
    if (typeof value === "string") ids.add(value);
  };
  const tier = oneOf("never", "ask", "task", "open");
  const conditions = {
    tier: oneOrMore(tier),
    class: oneOrMore(scalar((v) => typeof v === "string" && CLASS_NAME.test(v) && known.has(v))),
    place: oneOrMore(oneOf("same-project", "other-project", "everywhere")),
    speaker: oneOrMore(oneOf("user", "agent", "other")),
    origin: oneOrMore(oneOf("user", "agent")),
    trust: oneOrMore(oneOf("user", "external")),
    agent: oneOrMore(text(RULE_ID))
  };
  const read = rule(id, object({ ...conditions, crossing: flag, own: flag }, { nonempty: true }), ["share", "summary", "ask", "withhold"], "withhold");
  const write = rule(id, object({ ...conditions, forgotten: flag }, { nonempty: true }), ["store", "refuse"], "refuse");
  const builtIn = (cls) => object({
    tier,
    alert: flag,
    talkOnly: flag,
    words: wordList(cls.words ?? []),
    context: wordList(cls.context ?? []),
    except: wordList(cls.except ?? [])
  }, { nonempty: true });
  const classes2 = Object.fromEntries(Object.entries(base.classes).map(([name, cls]) => [name, builtIn(cls)]));
  classes2.secret = object({ tier: oneOf("never"), alert: flag }, { nonempty: true });
  const custom = object({
    tier,
    alert: flag,
    talkOnly: flag,
    words: wordList(void 0, 1),
    context: wordList(),
    except: wordList()
  }, { required: ["tier", "words"] });
  const check = object({
    $schema: text(),
    extends: oneOf("kite-default@0.2", "kite-default@0.1"),
    classes: object(classes2, { names: CLASS_NAME, others: custom }),
    rules: object({ read: list(read, { unique: false }), write: list(write, { unique: false }) }),
    places: object({ trusted: list(text(HOST)) }),
    alerts: object({ send: oneOf("any", "private", "high") })
  });
  check(json, "$", errors);
  return [...errors];
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function scalar(valid) {
  return (value, path, errors) => {
    if (!valid(value)) errors.add(path);
  };
}
var flag = scalar((value) => typeof value === "boolean");
var oneOf = (...allowed) => scalar((value) => allowed.includes(value));
var text = (pattern, limit = Infinity) => scalar((value) => typeof value === "string" && value.length <= limit && !UNPAIRED.test(value) && pattern?.test(value) !== false);
var TERM_LIMIT = 200;
var LIST_LIMIT = 1e3;
function wordList(inherited, least = 0) {
  const pattern = inherited ? TERM_EDIT : TERM;
  const check = list(text(pattern, TERM_LIMIT), { least });
  return (value, path, errors) => {
    const before = errors.size;
    check(value, path, errors);
    if (errors.size !== before || !Array.isArray(value)) return;
    const terms = inherited ? edited(inherited, value) : value;
    if (terms.length > LIST_LIMIT) errors.add(path);
  };
}
function list(item, { least = 0, unique = true } = {}) {
  return (value, path, errors) => {
    if (!Array.isArray(value)) {
      errors.add(path);
      return;
    }
    if (value.length < least || unique && new Set(value.map((entry) => JSON.stringify(entry))).size !== value.length) errors.add(path);
    value.forEach((entry, i) => item(entry, `${path}[${i}]`, errors));
  };
}
function oneOrMore(item) {
  const many = list(item, { least: 1 });
  return (value, path, errors) => (Array.isArray(value) ? many : item)(value, path, errors);
}
function object(members, { required = [], nonempty, names: names3, others } = {}) {
  return (value, path, errors) => {
    if (!isRecord(value)) {
      errors.add(path);
      return;
    }
    const keys = Object.keys(value);
    if (required.some((key) => !keys.includes(key)) || nonempty && keys.length === 0) errors.add(path);
    for (const key of keys) {
      const at = `${path}.${key}`;
      if (names3?.test(key) === false) errors.add(at);
      const check = Object.hasOwn(members, key) ? members[key] : others;
      if (check === void 0) errors.add(at);
      else check(value[key], at, errors);
    }
  };
}
function names(value, name) {
  return Array.isArray(value) ? value.includes(name) : value === name;
}
function rule(id, when, actions, closed) {
  const fields2 = object({ id, if: when, then: oneOf(...actions) }, { required: ["id", "then"] });
  return (value, path, errors) => {
    fields2(value, path, errors);
    if (!isRecord(value) || !isRecord(value.if) || !Object.hasOwn(value, "then")) return;
    if ((names(value.if.tier, "never") || names(value.if.class, "secret")) && value.then !== closed) errors.add(`${path}.then`);
  };
}

// ../kite/hooks/policy-data.ts
var DEFAULT_POLICY = {
  "$schema": "./policy.schema.json",
  "profile": "kite-default",
  "version": "0.2",
  "classes": {
    "secret": {
      "tier": "never",
      "alert": true
    },
    "identity": {
      "tier": "ask",
      "alert": true,
      "words": [
        "passport",
        "driver's license",
        "drivers license",
        "driver license",
        "id card",
        "ssn",
        "social security",
        "green card",
        "national id",
        "visa application",
        "birth certificate",
        "marriage certificate",
        "divorce certificate",
        "\u8EAB\u4EFD\u8BC1",
        "\u62A4\u7167",
        "\u9A7E\u7167",
        "\u9A7E\u9A76\u8BC1",
        "\u7B7E\u8BC1",
        "\u7EFF\u5361",
        "\u5C45\u4F4F\u8BC1",
        "\u6237\u53E3",
        "\u793E\u4FDD\u53F7",
        "\u51FA\u751F\u8BC1\u660E",
        "\u7ED3\u5A5A\u8BC1",
        "\u79BB\u5A5A\u8BC1",
        "\u99D5\u7167",
        "\u99D5\u99DB\u8B49",
        "\u5C45\u4F4F\u8B49",
        "\u6236\u53E3",
        "\u51FA\u751F\u8B49\u660E",
        "\u7D50\u5A5A\u8B49",
        "\u96E2\u5A5A\u8B49",
        "\u8EAB\u4EFD\u8B49",
        "\u8EAB\u5206\u8B49",
        "\u8B77\u7167",
        "\u7C3D\u8B49",
        "\u7DA0\u5361",
        "\u793E\u4FDD\u865F",
        "travel document",
        "visa renewal",
        "visa interview",
        "visa expires",
        "visa paperwork",
        "work visa",
        "residence permit",
        "national insurance number",
        "\u901A\u884C\u8BC1",
        "\u901A\u884C\u8B49",
        "\u56DE\u4E61\u8BC1",
        "\u56DE\u9109\u8B49"
      ],
      "context": [
        "passport",
        "driver's license",
        "drivers license",
        "driver license",
        "id card",
        "ssn",
        "green card",
        "national id",
        "\u8EAB\u4EFD\u8BC1",
        "\u62A4\u7167",
        "\u7B7E\u8BC1",
        "\u7EFF\u5361",
        "\u793E\u4FDD\u53F7",
        "\u8EAB\u4EFD\u8B49",
        "\u8EAB\u5206\u8B49",
        "\u8B77\u7167",
        "\u7C3D\u8B49",
        "\u7DA0\u5361",
        "\u793E\u4FDD\u865F",
        "travel document",
        "visa renewal",
        "visa interview",
        "visa expires",
        "visa paperwork",
        "work visa",
        "residence permit",
        "national insurance number",
        "\u901A\u884C\u8BC1",
        "\u901A\u884C\u8B49",
        "\u56DE\u4E61\u8BC1",
        "\u56DE\u9109\u8B49",
        "social security",
        "visa application",
        "birth certificate",
        "\u9A7E\u7167",
        "\u99D5\u7167"
      ],
      "except": [
        "passport.js",
        "passportjs",
        "passport-local",
        "passport-jwt",
        "passport-google",
        "passport-oauth",
        "passport strategy",
        "\u9A8C\u7B7E\u8BC1\u4E66",
        "\u9A57\u7C3D\u8B49\u66F8"
      ]
    },
    "health": {
      "tier": "ask",
      "alert": true,
      "words": [
        "doctor",
        "dr.",
        "clinic",
        "hospital",
        "therapy",
        "therapist",
        "dentist",
        "dental",
        "lab results",
        "lab result",
        "blood test",
        "blood work",
        "prescription",
        "pharmacy",
        "diagnosed with",
        "medical",
        "annual checkup",
        "annual check-up",
        "medical checkup",
        "health checkup",
        "dental checkup",
        "physical exam",
        "physio",
        "physiotherapy",
        "physiotherapist",
        "physical therapy",
        "mri",
        "ct scan",
        "x-ray",
        "ultrasound",
        "dermatologist",
        "dermatology",
        "cardiology",
        "psychiatrist",
        "psychologist",
        "counseling",
        "counselling",
        "surgery",
        "pregnancy",
        "pregnant",
        "ob-gyn",
        "urgent care",
        "mental health",
        "medication",
        "\u533B\u9662",
        "\u4F53\u68C0",
        "\u95E8\u8BCA",
        "\u770B\u75C5",
        "\u533B\u751F",
        "\u7259\u533B",
        "\u7259\u79D1",
        "\u8BCA\u6240",
        "\u590D\u8BCA",
        "\u6302\u53F7",
        "\u5904\u65B9",
        "\u836F\u623F",
        "\u75C5\u5386",
        "\u5316\u9A8C",
        "\u6838\u78C1",
        "\u5FC3\u7406\u54A8\u8BE2",
        "\u4F4F\u9662",
        "\u624B\u672F",
        "\u6000\u5B55",
        "\u4EA7\u68C0",
        "\u770B\u7259",
        "\u5403\u836F",
        "\u6291\u90C1",
        "\u7126\u8651\u75C7",
        "\u75C5\u5047",
        "pregnancy test",
        "pregnancy tests",
        "mri test",
        "mri tests",
        "medical test",
        "medical tests",
        "\u7259\u91AB",
        "\u8907\u8A3A",
        "\u8986\u8A3A",
        "\u5316\u9A57",
        "\u5FC3\u7406\u8AEE\u8A62",
        "\u61F7\u5B55",
        "\u7522\u6AA2",
        "\u5403\u85E5",
        "\u6291\u9B31",
        "\u7126\u616E\u75C7",
        "\u6182\u9B31\u75C7",
        "\u5FE7\u90C1\u75C7",
        "\u91AB\u9662",
        "\u9AD4\u6AA2",
        "\u9580\u8A3A",
        "\u91AB\u751F",
        "\u8A3A\u6240",
        "\u639B\u865F",
        "\u8655\u65B9",
        "\u85E5\u623F",
        "\u75C5\u6B77",
        "\u624B\u8853",
        "hiv",
        "anxiety",
        "depression",
        "depressive disorder",
        "adhd",
        "bipolar",
        "schizophrenia",
        "autism",
        "autistic",
        "dementia",
        "alzheimer's",
        "alzheimers",
        "parkinson's",
        "epilepsy",
        "asthma",
        "diabetes",
        "diabetic",
        "cancer",
        "chemo",
        "chemotherapy",
        "radiotherapy",
        "miscarriage",
        "rehab",
        "ozempic",
        "wegovy",
        "lexapro",
        "zoloft",
        "prozac",
        "adderall",
        "xanax",
        "insulin",
        "metformin",
        "penicillin",
        "allergic to",
        "allergy",
        "allergies",
        "meds",
        "antidepressant",
        "antidepressants",
        "diagnosis",
        "migraine",
        "migraines",
        "ptsd",
        "insomnia",
        "hepatitis",
        "ivf",
        "infertility",
        "endometriosis",
        "eating disorder",
        "anorexia",
        "bulimia",
        "biopsy",
        "tumor",
        "tumour",
        "colonoscopy",
        "mammogram",
        "\u7CD6\u5C3F\u75C5",
        "\u764C",
        "\u5316\u7597",
        "\u653E\u7597",
        "\u786E\u8BCA",
        "\u6291\u90C1\u75C7",
        "\u9AD8\u8840\u538B",
        "\u5FC3\u810F\u75C5",
        "\u54EE\u5598",
        "\u5931\u7720",
        "\u6D41\u4EA7",
        "\u80BF\u7624",
        "\u75F4\u5446",
        "\u963F\u5C14\u8328\u6D77\u9ED8",
        "\u81EA\u95ED\u75C7",
        "\u591A\u52A8\u75C7",
        "\u8FC7\u654F",
        "\u766B\u75EB",
        "\u827E\u6ECB",
        "\u4E0D\u5B55",
        "\u5316\u7642",
        "\u653E\u7642",
        "\u78BA\u8A3A",
        "\u6291\u9B31\u75C7",
        "\u9AD8\u8840\u58D3",
        "\u5FC3\u81DF\u75C5",
        "\u6D41\u7522",
        "\u816B\u7624",
        "\u7661\u5446",
        "\u81EA\u9589\u75C7",
        "\u904E\u52D5\u75C7",
        "\u904E\u654F",
        "\u7672\u7647",
        "\u611B\u6ECB",
        "\u3046\u3064\u75C5",
        "\u901A\u9662",
        "\u5165\u9662",
        "\u75C5\u9662",
        "\u598A\u5A20",
        "\u670D\u85AC",
        "\u6295\u85AC",
        "\u85AC\u3092\u98F2",
        "\u6297\u304C\u3093\u5264",
        "\u8A3A\u65AD",
        "\u7CBE\u795E\u79D1",
        "\u5FC3\u7642\u5185\u79D1",
        "\u767A\u9054\u969C\u5BB3",
        "\u4E0D\u598A",
        "\u6D41\u7523",
        "\u8A8D\u77E5\u75C7",
        "gastritis",
        "had a stroke",
        "root canal",
        "kidney failure",
        "\u9AA8\u6298",
        "\u4E2D\u98CE",
        "\u4E2D\u98A8",
        "\u900F\u6790",
        "blood pressure",
        "dialysis",
        "injury",
        "injuries",
        "injured",
        "allergic",
        "pediatrician",
        "paediatrician",
        "health scare",
        "check-up",
        "health risk",
        "chronic pain",
        "in pain",
        "heart attack",
        "heart palpitations",
        "\u8840\u538B",
        "\u8840\u58D3",
        "\u6025\u8BCA",
        "\u6025\u8A3A",
        "\u80BA\u708E",
        "\u53D1\u70E7",
        "\u767C\u71D2",
        "\u53D7\u4F24",
        "\u53D7\u50B7",
        "diagnosed"
      ],
      "context": [
        "doctor",
        "dr.",
        "clinic",
        "hospital",
        "therapy",
        "dentist",
        "dental",
        "lab results",
        "lab result",
        "prescription",
        "pharmacy",
        "medical",
        "health checkup",
        "physio",
        "physical therapy",
        "mri",
        "ct scan",
        "x-ray",
        "ultrasound",
        "dermatology",
        "cardiology",
        "counseling",
        "counselling",
        "surgery",
        "pregnancy",
        "urgent care",
        "mental health",
        "medication",
        "\u533B\u9662",
        "\u4F53\u68C0",
        "\u95E8\u8BCA",
        "\u533B\u751F",
        "\u7259\u79D1",
        "\u8BCA\u6240",
        "\u6302\u53F7",
        "\u5904\u65B9",
        "\u836F\u623F",
        "\u75C5\u5386",
        "\u6838\u78C1",
        "\u624B\u672F",
        "\u91AB\u9662",
        "\u9AD4\u6AA2",
        "\u9580\u8A3A",
        "\u91AB\u751F",
        "\u8A3A\u6240",
        "\u639B\u865F",
        "\u8655\u65B9",
        "\u85E5\u623F",
        "\u75C5\u6B77",
        "\u624B\u8853",
        "cancer",
        "allergy",
        "allergies",
        "diagnosis",
        "tumor",
        "tumour",
        "insulin",
        "\u786E\u8BCA",
        "\u78BA\u8A3A",
        "\u8A3A\u65AD",
        "\u75C5\u9662",
        "blood pressure",
        "dialysis",
        "injury",
        "injuries",
        "injured",
        "allergic",
        "pediatrician",
        "paediatrician",
        "health scare",
        "check-up",
        "health risk",
        "chronic pain",
        "in pain",
        "heart attack",
        "heart palpitations",
        "\u8840\u538B",
        "\u8840\u58D3",
        "\u6025\u8BCA",
        "\u6025\u8A3A",
        "\u80BA\u708E",
        "\u53D1\u70E7",
        "\u767C\u71D2",
        "\u53D7\u4F24",
        "\u53D7\u50B7",
        "diagnosed"
      ],
      "except": [
        "kite doctor"
      ]
    },
    "salary": {
      "tier": "ask",
      "alert": true,
      "words": [
        "salary",
        "salaries",
        "payroll",
        "comp review",
        "compensation",
        "offer letter",
        "pay stub",
        "paystub",
        "payslip",
        "pay slip",
        "annual bonus",
        "signing bonus",
        "year-end bonus",
        "bonus payout",
        "equity grant",
        "stock grant",
        "rsu",
        "rsus",
        "vesting",
        "my performance review",
        "your performance review",
        "annual performance review",
        "performance appraisal",
        "pay raise",
        "pay rise",
        "\u5DE5\u8D44",
        "\u85AA\u8D44",
        "\u85AA\u6C34",
        "\u85AA\u916C",
        "\u5E74\u85AA",
        "\u6708\u85AA",
        "\u5956\u91D1",
        "\u5E74\u7EC8\u5956",
        "\u7EE9\u6548\u9762\u8C08",
        "\u7EE9\u6548\u8BC4\u7EA7",
        "\u7EE9\u6548\u5956\u91D1",
        "\u7EE9\u6548\u7ED3\u679C",
        "\u6211\u7684\u7EE9\u6548",
        "\u8C03\u85AA",
        "\u6DA8\u85AA",
        "\u671F\u6743",
        "\u5DE5\u8D44\u6761",
        "\u5E74\u7D42\u734E",
        "\u7E3E\u6548\u9762\u8AC7",
        "\u6211\u7684\u7E3E\u6548",
        "\u8ABF\u85AA",
        "\u6F32\u85AA",
        "\u5DE5\u8CC7\u689D",
        "\u85AA\u8CC7",
        "\u734E\u91D1",
        "\u7E3E\u6548\u8A55\u7D1A",
        "\u7E3E\u6548\u734E\u91D1",
        "\u7E3E\u6548\u7D50\u679C",
        "\u671F\u6B0A",
        "\u5DE5\u8CC7",
        "pay stubs",
        "bonus came in",
        "negotiating comp",
        "\u6BCF\u6708\u5230\u624B",
        "\u6BCF\u4E2A\u6708\u5230\u624B",
        "\u6BCF\u6708\u80FD\u6323",
        "\u6BCF\u5C0F\u65F6\u80FD\u6323",
        "\u4E00\u5929\u6323",
        "\u6708\u6536\u5165",
        "\u5E74\u6536\u5165",
        "got paid",
        "was paid",
        "were paid",
        "been paid",
        "\u53D1\u5DE5\u8D44",
        "\u9886\u5DE5\u8D44",
        "\u62FF\u5230\u5DE5\u8D44",
        "\u85AA\u6C34\u5230\u8D26"
      ],
      "context": [
        "salary",
        "salaries",
        "payroll",
        "comp review",
        "compensation",
        "offer letter",
        "bonus payout",
        "equity grant",
        "stock grant",
        "rsu",
        "rsus",
        "vesting",
        "annual performance review",
        "performance appraisal",
        "\u5DE5\u8D44",
        "\u85AA\u8D44",
        "\u85AA\u6C34",
        "\u85AA\u916C",
        "\u5956\u91D1",
        "\u7EE9\u6548\u8BC4\u7EA7",
        "\u7EE9\u6548\u5956\u91D1",
        "\u7EE9\u6548\u7ED3\u679C",
        "\u671F\u6743",
        "\u85AA\u8CC7",
        "\u734E\u91D1",
        "\u7E3E\u6548\u8A55\u7D1A",
        "\u7E3E\u6548\u734E\u91D1",
        "\u7E3E\u6548\u7D50\u679C",
        "\u671F\u6B0A",
        "\u5DE5\u8CC7",
        "pay stubs",
        "pay stub",
        "pay slip",
        "signing bonus",
        "annual bonus",
        "bonus came in",
        "negotiating comp",
        "\u6BCF\u6708\u5230\u624B",
        "\u6BCF\u4E2A\u6708\u5230\u624B",
        "\u6BCF\u6708\u80FD\u6323",
        "\u6BCF\u5C0F\u65F6\u80FD\u6323",
        "\u4E00\u5929\u6323",
        "\u6708\u6536\u5165",
        "\u5E74\u6536\u5165",
        "got paid",
        "was paid",
        "were paid",
        "been paid",
        "\u53D1\u5DE5\u8D44",
        "\u9886\u5DE5\u8D44",
        "\u62FF\u5230\u5DE5\u8D44",
        "\u85AA\u6C34\u5230\u8D26"
      ],
      "except": [
        "vesting contract",
        "token vesting"
      ]
    },
    "money": {
      "tier": "ask",
      "alert": false,
      "words": [
        "invoice",
        "invoices",
        "bank",
        "banking",
        "bank statement",
        "account statement",
        "tax",
        "taxes",
        "tax return",
        "irs",
        "w-2",
        "1099",
        "credit card",
        "debit card",
        "card ending",
        "card number",
        "wire transfer",
        "receipt",
        "receipts",
        "reimbursement",
        "expense report",
        "mortgage",
        "loan",
        "rent",
        "venmo",
        "paypal",
        "zelle",
        "\u53D1\u7968",
        "\u62A5\u9500",
        "\u8D26\u5355",
        "\u7A0E\u52A1",
        "\u4E2A\u7A0E",
        "\u9000\u7A0E",
        "\u7EB3\u7A0E",
        "\u4FE1\u7528\u5361",
        "\u94F6\u884C\u5361\u53F7",
        "\u94F6\u884C\u8D26\u6237",
        "\u94F6\u884C\u8D26\u53F7",
        "\u94F6\u884C\u8F6C\u8D26",
        "\u94F6\u884C\u6D41\u6C34",
        "\u94F6\u884C\u5BF9\u8D26\u5355",
        "\u8F6C\u8D26",
        "\u623F\u79DF",
        "\u8D37\u6B3E",
        "\u6536\u636E",
        "\u500B\u7A05",
        "\u9000\u7A05",
        "cc#",
        "brokerage account",
        "brokerage acct",
        "checking account",
        "savings account",
        "\u767C\u7968",
        "\u5831\u92B7",
        "\u5E33\u55AE",
        "\u8CEC\u55AE",
        "\u7A05\u52D9",
        "\u7D0D\u7A05",
        "\u9280\u884C\u5361\u865F",
        "\u9280\u884C\u5E33\u6236",
        "\u9280\u884C\u8CEC\u6236",
        "\u9280\u884C\u5E33\u865F",
        "\u9280\u884C\u8CEC\u865F",
        "\u9280\u884C\u8F49\u5E33",
        "\u9280\u884C\u8F49\u8CEC",
        "\u9280\u884C\u6D41\u6C34",
        "\u9280\u884C\u5C0D\u5E33\u55AE",
        "\u8F49\u5E33",
        "\u8F49\u8CEC",
        "\u8CB8\u6B3E",
        "\u6536\u64DA"
      ],
      "context": [
        "invoice",
        "invoices",
        "bank",
        "banking",
        "bank statement",
        "account statement",
        "tax",
        "taxes",
        "irs",
        "w-2",
        "1099",
        "card ending",
        "card number",
        "wire transfer",
        "receipt",
        "receipts",
        "reimbursement",
        "expense report",
        "mortgage",
        "loan",
        "rent",
        "venmo",
        "paypal",
        "zelle",
        "\u53D1\u7968",
        "\u62A5\u9500",
        "\u8D26\u5355",
        "\u7A0E\u52A1",
        "\u7EB3\u7A0E",
        "\u94F6\u884C\u5361\u53F7",
        "\u94F6\u884C\u8D26\u6237",
        "\u94F6\u884C\u8D26\u53F7",
        "\u94F6\u884C\u8F6C\u8D26",
        "\u94F6\u884C\u6D41\u6C34",
        "\u94F6\u884C\u5BF9\u8D26\u5355",
        "\u8F6C\u8D26",
        "\u623F\u79DF",
        "\u8D37\u6B3E",
        "\u6536\u636E",
        "cc#",
        "brokerage account",
        "brokerage acct",
        "checking account",
        "savings account",
        "\u767C\u7968",
        "\u5831\u92B7",
        "\u5E33\u55AE",
        "\u8CEC\u55AE",
        "\u7A05\u52D9",
        "\u7D0D\u7A05",
        "\u9280\u884C\u5361\u865F",
        "\u9280\u884C\u5E33\u6236",
        "\u9280\u884C\u8CEC\u6236",
        "\u9280\u884C\u5E33\u865F",
        "\u9280\u884C\u8CEC\u865F",
        "\u9280\u884C\u8F49\u5E33",
        "\u9280\u884C\u8F49\u8CEC",
        "\u9280\u884C\u6D41\u6C34",
        "\u9280\u884C\u5C0D\u5E33\u55AE",
        "\u8F49\u5E33",
        "\u8F49\u8CEC",
        "\u8CB8\u6B3E",
        "\u6536\u64DA",
        "credit card",
        "debit card",
        "tax return",
        "\u4FE1\u7528\u5361"
      ],
      "except": [
        "bank holiday",
        "bank holidays",
        "memory bank",
        "memory banks",
        "question bank",
        "test bank",
        "power bank",
        "word bank",
        "sound bank",
        "read receipt",
        "read receipts",
        "delivery receipt",
        "delivery receipts",
        "receipt printer",
        "technical debt",
        "tech debt"
      ]
    },
    "legal": {
      "tier": "ask",
      "alert": false,
      "words": [
        "contracts",
        "employment contract",
        "signed contract",
        "rental contract",
        "lease agreement",
        "contract draft",
        "nda",
        "msa",
        "redline",
        "redlines",
        "legal@",
        "lawyer",
        "attorney",
        "lawsuit",
        "litigation",
        "subpoena",
        "settlement agreement",
        "term sheet",
        "\u5408\u540C",
        "\u5F8B\u5E08",
        "\u6CD5\u52A1",
        "\u8BC9\u8BBC",
        "\u4FDD\u5BC6\u534F\u8BAE",
        "\u8D77\u8BC9",
        "\u4EF2\u88C1",
        "\u8D77\u8A34",
        "\u5F8B\u5E2B",
        "\u6CD5\u52D9",
        "\u8A34\u8A1F",
        "\u4FDD\u5BC6\u5354\u8B70",
        "arrest",
        "arrested",
        "dui",
        "dwi",
        "criminal record",
        "restraining order",
        "sued",
        "bankruptcy",
        "bankrupt",
        "probation",
        "parole",
        "custody",
        "overstayed",
        "deportation",
        "deported",
        "felony",
        "misdemeanor",
        "convicted",
        "jail",
        "prison",
        "court date",
        "court hearing",
        "\u7834\u7523",
        "\u88AB\u544A",
        "\u539F\u544A",
        "\u902E\u6355",
        "\u5224\u5211",
        "\u5750\u7262",
        "\u62D8\u7559",
        "\u524D\u79D1",
        "\u5B98\u53F8",
        "\u7834\u4EA7",
        "\u6CD5\u9662",
        "\u6CD5\u5EAD",
        "due in court",
        "going to court",
        "pleaded guilty",
        "plead guilty",
        "pled guilty",
        "charged with",
        "appealing his sentence",
        "appealing her sentence",
        "\u51FA\u5EAD",
        "\u5224\u51B3",
        "\u5224\u6C7A",
        "\u4E0A\u8BC9",
        "\u4E0A\u8A34",
        "\u7F13\u5211",
        "\u7DE9\u5211",
        "\u5F00\u5EAD",
        "\u958B\u5EAD",
        "\u4F20\u7968",
        "\u50B3\u7968"
      ],
      "context": [
        "contracts",
        "employment contract",
        "signed contract",
        "contract draft",
        "nda",
        "msa",
        "redline",
        "redlines",
        "legal@",
        "lawyer",
        "attorney",
        "litigation",
        "term sheet",
        "\u5408\u540C",
        "\u5F8B\u5E08",
        "\u6CD5\u52A1",
        "\u8BC9\u8BBC",
        "\u4FDD\u5BC6\u534F\u8BAE",
        "\u5F8B\u5E2B",
        "\u6CD5\u52D9",
        "\u8A34\u8A1F",
        "\u4FDD\u5BC6\u5354\u8B70",
        "bankruptcy",
        "bankrupt",
        "probation",
        "custody",
        "jail",
        "prison",
        "\u7834\u4EA7",
        "\u6CD5\u9662",
        "\u6CD5\u5EAD",
        "lawsuit",
        "court hearing",
        "court date",
        "due in court",
        "going to court",
        "pleaded guilty",
        "plead guilty",
        "pled guilty",
        "charged with",
        "appealing his sentence",
        "appealing her sentence",
        "\u51FA\u5EAD",
        "\u5224\u51B3",
        "\u5224\u6C7A",
        "\u4E0A\u8BC9",
        "\u4E0A\u8A34",
        "\u7F13\u5211",
        "\u7DE9\u5211",
        "\u5F00\u5EAD",
        "\u958B\u5EAD",
        "\u4F20\u7968",
        "\u50B3\u7968"
      ],
      "except": [
        "smart contracts",
        "api contracts",
        "data contracts",
        "code contracts",
        "tool contracts",
        "mcp contracts",
        "interface contracts",
        "schema contracts",
        "\u88AB\u6355\u83B7",
        "\u88AB\u6355\u7372"
      ]
    },
    "family": {
      "tier": "ask",
      "alert": false,
      "words": [
        "pick up the kids",
        "pick up kids",
        "school pickup",
        "school run",
        "kid",
        "kids",
        "daycare",
        "my family",
        "our family",
        "family dinner",
        "family trip",
        "family vacation",
        "family visit",
        "family emergency",
        "family reunion",
        "parent-teacher",
        "pta",
        "babysitter",
        "nanny",
        "my wife",
        "my husband",
        "my son",
        "my daughter",
        "my kids",
        "my parents",
        "my mom",
        "my dad",
        "divorce",
        "\u63A5\u5B69\u5B50",
        "\u5BB6\u957F\u4F1A",
        "\u5B69\u5B50",
        "\u8001\u5A46",
        "\u8001\u516C",
        "\u5973\u513F",
        "\u513F\u5B50",
        "\u5E7C\u513F\u56ED",
        "\u7238\u5988",
        "\u7236\u6BCD",
        "\u5BB6\u4EBA",
        "\u5E26\u5A03",
        "\u5C0F\u5B69",
        "\u79BB\u5A5A",
        "\u5973\u5152",
        "\u5152\u5B50",
        "\u7238\u5ABD",
        "\u5E36\u5A03",
        "\u96E2\u5A5A",
        "\u5BB6\u9577\u6703",
        "\u5E7C\u5152\u5712",
        "my brother",
        "my sister",
        "my ex",
        "\u59BB",
        "\u5B50\u4F9B",
        "\u606F\u5B50",
        "\u4E21\u89AA",
        "\u5BB6\u65CF",
        "family time",
        "family photos",
        "family activities",
        "family gathering",
        "family moments",
        "family game",
        "family bond",
        "family support",
        "family road trip",
        "with family",
        "friends and family",
        "family members",
        "family life",
        "wedding",
        "married",
        "marriage",
        "honeymoon",
        "adoption agencies",
        "adoption agency",
        "adoption process",
        "adoption advice",
        "\u7236\u4EB2",
        "\u7236\u89AA",
        "\u6BCD\u4EB2",
        "\u6BCD\u89AA",
        "\u5988\u5988",
        "\u5ABD\u5ABD",
        "\u7238\u7238",
        "\u59D0\u59D0",
        "\u54E5\u54E5",
        "\u59B9\u59B9",
        "\u5F1F\u5F1F",
        "\u7237\u7237",
        "\u723A\u723A",
        "\u5976\u5976",
        "\u5916\u5A46",
        "\u5916\u516C",
        "\u59E5\u59E5",
        "\u59E5\u7237",
        "\u5144\u5F1F\u59D0\u59B9",
        "\u7231\u4EBA",
        "\u611B\u4EBA",
        "\u4E08\u592B",
        "\u592A\u592A",
        "\u7ED3\u5A5A",
        "\u7D50\u5A5A",
        "\u5A5A\u793C",
        "\u5A5A\u79AE",
        "\u914D\u5076",
        "\u6211\u5988",
        "\u6211\u7238",
        "\u6211\u5ABD"
      ],
      "context": [
        "kid",
        "kids",
        "daycare",
        "parent-teacher",
        "pta",
        "babysitter",
        "nanny",
        "\u5BB6\u957F\u4F1A",
        "\u5B69\u5B50",
        "\u5E7C\u513F\u56ED",
        "\u5C0F\u5B69",
        "\u5BB6\u9577\u6703",
        "\u5E7C\u5152\u5712",
        "family dinner",
        "family time",
        "family photos",
        "family activities",
        "family gathering",
        "family moments",
        "family game",
        "family bond",
        "family support",
        "family road trip",
        "with family",
        "friends and family",
        "family members",
        "family life",
        "wedding",
        "married",
        "marriage",
        "honeymoon",
        "adoption agencies",
        "adoption agency",
        "adoption process",
        "adoption advice",
        "\u7236\u4EB2",
        "\u7236\u89AA",
        "\u6BCD\u4EB2",
        "\u6BCD\u89AA",
        "\u5988\u5988",
        "\u5ABD\u5ABD",
        "\u7238\u7238",
        "\u59D0\u59D0",
        "\u54E5\u54E5",
        "\u59B9\u59B9",
        "\u5F1F\u5F1F",
        "\u7237\u7237",
        "\u723A\u723A",
        "\u5976\u5976",
        "\u5916\u5A46",
        "\u5916\u516C",
        "\u59E5\u59E5",
        "\u59E5\u7237",
        "\u5144\u5F1F\u59D0\u59B9",
        "\u7231\u4EBA",
        "\u611B\u4EBA",
        "\u4E08\u592B",
        "\u592A\u592A",
        "\u7ED3\u5A5A",
        "\u7D50\u5A5A",
        "\u5A5A\u793C",
        "\u5A5A\u79AE",
        "\u914D\u5076",
        "\u6211\u5988",
        "\u6211\u7238",
        "\u6211\u5ABD"
      ],
      "except": [
        "\u5B69\u5B50\u738B",
        "kid-friendly",
        "marriage certificate"
      ]
    },
    "personal": {
      "tier": "ask",
      "alert": false,
      "talkOnly": true,
      "words": [
        "resign",
        "resigning",
        "resignation",
        "two weeks notice",
        "two weeks' notice",
        "thinking about leaving",
        "leaving the company",
        "leaving the team",
        "i'm quitting",
        "quitting my job",
        "quit my job",
        "job offer",
        "other offer",
        "burnout",
        "burned out",
        "burnt out",
        "just between us",
        "between us,",
        "between you and me",
        "don't tell anyone",
        "off the record",
        "personal reasons",
        "personal matter",
        "divorce",
        "breakup",
        "broke up",
        "sick leave",
        "out sick",
        "calling in sick",
        "called in sick",
        "illness",
        "\u79BB\u804C",
        "\u8F9E\u804C",
        "\u8DF3\u69FD",
        "\u4E0D\u5E72\u4E86",
        "\u79C1\u4E8B",
        "\u4E2A\u4EBA\u539F\u56E0",
        "\u522B\u544A\u8BC9\u522B\u4EBA",
        "\u4E0D\u8981\u544A\u8BC9\u522B\u4EBA",
        "\u522B\u8DDF\u522B\u4EBA\u8BF4",
        "\u5BB6\u91CC\u6709\u4E8B",
        "\u8EAB\u4F53\u4E0D\u8212\u670D",
        "\u751F\u75C5",
        "\u8BF7\u75C5\u5047",
        "\u79BB\u5A5A",
        "\u5206\u624B",
        "lost my job",
        "lost his job",
        "lost her job",
        "lost their job",
        "lost your job",
        "job loss",
        "laid off",
        "handing in my notice",
        "handed in my notice",
        "gave notice",
        "plan to quit",
        "plans to quit",
        "quit his job",
        "quit her job",
        "quit their job",
        "split up with",
        "split up in",
        "\u6362\u5DE5\u4F5C",
        "\u63DB\u5DE5\u4F5C",
        "\u8F9E\u5448",
        "\u8FAD\u5448",
        "\u627E\u4E0B\u5BB6",
        "\u5931\u4E1A",
        "\u5931\u696D",
        "\u88AB\u88C1",
        "got fired",
        "was fired",
        "were fired",
        "been fired",
        "\u88AB\u8F9E\u9000",
        "\u88AB\u89E3\u96C7",
        "\u88AB\u5F00\u9664"
      ],
      "context": [
        "resign",
        "resigning",
        "resignation",
        "job offer",
        "other offer",
        "job loss",
        "burnout",
        "illness",
        "sick leave",
        "was fired",
        "were fired",
        "been fired"
      ]
    }
  },
  "cues": {
    "personal": [
      "i",
      "me",
      "my",
      "myself",
      "he",
      "him",
      "his",
      "himself",
      "she",
      "her",
      "hers",
      "herself",
      "user",
      "wife",
      "husband",
      "spouse",
      "son",
      "daughter",
      "mom",
      "mum",
      "mother",
      "dad",
      "father",
      "parents",
      "brother",
      "sister",
      "grandma",
      "grandpa",
      "grandmother",
      "grandfather",
      "landlord",
      "boss",
      "friend",
      "accountant",
      "today",
      "tonight",
      "tomorrow",
      "yesterday",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
      "mondays",
      "tuesdays",
      "wednesdays",
      "thursdays",
      "fridays",
      "saturdays",
      "sundays",
      "weekend",
      "this week",
      "next week",
      "last week",
      "this month",
      "next month",
      "last month",
      "this year",
      "next year",
      "last year",
      "appointment",
      "vacation",
      "school",
      "\u6211",
      "\u4ED6",
      "\u5979",
      "\u7528\u6237",
      "\u5BB6\u4EBA",
      "\u5BB6\u91CC",
      "\u8001\u5A46",
      "\u8001\u516C",
      "\u59BB\u5B50",
      "\u4E08\u592B",
      "\u7231\u4EBA",
      "\u513F\u5B50",
      "\u5973\u513F",
      "\u7238\u7238",
      "\u5988\u5988",
      "\u7236\u6BCD",
      "\u7238\u5988",
      "\u623F\u4E1C",
      "\u8001\u677F",
      "\u670B\u53CB",
      "\u4ECA\u5929",
      "\u660E\u5929",
      "\u540E\u5929",
      "\u6628\u5929",
      "\u4ECA\u665A",
      "\u4E0B\u5468",
      "\u8FD9\u5468",
      "\u672C\u5468",
      "\u4E0A\u5468",
      "\u4E0B\u4E2A\u6708",
      "\u8FD9\u4E2A\u6708",
      "\u4E0A\u4E2A\u6708",
      "\u6708\u5E95",
      "\u5E74\u540E",
      "\u661F\u671F",
      "\u5468\u4E00",
      "\u5468\u4E8C",
      "\u5468\u4E09",
      "\u5468\u56DB",
      "\u5468\u4E94",
      "\u5468\u516D",
      "\u5468\u65E5",
      "\u4E0A\u5348",
      "\u4E0B\u5348",
      "\u665A\u4E0A",
      "\u8BF7\u5047",
      "\u653E\u5047",
      "\u5B66\u6821",
      "\u7528\u6236",
      "\u5BB6\u88E1",
      "\u5152\u5B50",
      "\u5973\u5152",
      "\u5ABD\u5ABD",
      "\u7238\u5ABD",
      "\u623F\u6771",
      "\u8001\u95C6",
      "\u5F8C\u5929",
      "\u4E0B\u9031",
      "\u9019\u9031",
      "\u672C\u9031",
      "\u4E0A\u9031",
      "\u4E0B\u500B\u6708",
      "\u9019\u500B\u6708",
      "\u4E0A\u500B\u6708",
      "\u5E74\u5F8C",
      "\u9031\u4E00",
      "\u9031\u4E8C",
      "\u9031\u4E09",
      "\u9031\u56DB",
      "\u9031\u4E94",
      "\u9031\u516D",
      "\u9031\u65E5",
      "\u8ACB\u5047",
      "\u5B78\u6821",
      "admitted",
      "hospitalized",
      "diagnosed",
      "treatment",
      "undergoing",
      "prescribed",
      "recovering",
      "\u4F4F\u9662",
      "\u51FA\u9662",
      "\u786E\u8BCA",
      "\u78BA\u8A3A",
      "\u6CBB\u7597",
      "\u6CBB\u7642",
      "\u590D\u67E5",
      "\u5FA9\u67E5",
      "\u590D\u8BCA",
      "\u56DE\u8BCA",
      "they",
      "them",
      "their",
      "theirs",
      "themselves",
      "\u4ED6\u4EEC",
      "\u5979\u4EEC",
      "\u4ED6\u5011",
      "\u5979\u5011",
      "\u4F60",
      "\u60A8"
    ],
    "possessive": [
      "my",
      "his",
      "her",
      "your",
      "user's",
      "\u6211\u7684",
      "\u4ED6\u7684",
      "\u5979\u7684",
      "\u6211",
      "\u4ED6",
      "\u5979",
      "\u4F60\u7684",
      "their",
      "\u4ED6\u4EEC\u7684",
      "\u5979\u4EEC\u7684",
      "\u4ED6\u5011\u7684",
      "\u5979\u5011\u7684",
      "\u60A8\u7684"
    ],
    "software": [
      "api",
      "apis",
      "sdk",
      "endpoint",
      "endpoints",
      "microservice",
      "module",
      "modules",
      "component",
      "components",
      "schema",
      "schemas",
      "column",
      "columns",
      "index",
      "indexes",
      "database",
      "db",
      "cron",
      "pipeline",
      "parser",
      "parsers",
      "renderer",
      "importer",
      "exporter",
      "generator",
      "locator",
      "viewer",
      "editor",
      "flag",
      "flags",
      "mode",
      "config",
      "repo",
      "repository",
      "pr",
      "ci",
      "fixture",
      "fixtures",
      "seed",
      "mock",
      "stub",
      "deploy",
      "webhook",
      "webhooks",
      "payload",
      "json",
      "xml",
      "yaml",
      "ocr",
      "ui",
      "ux",
      "sql",
      "url",
      "uuid",
      "server",
      "backend",
      "frontend",
      "workflow",
      "logic",
      "engine",
      "adapter",
      "handler",
      "middleware",
      "hook",
      "plugin",
      "migration",
      "cache",
      "rounding",
      "precision",
      "tokenization",
      "validation",
      "checksum",
      "layout",
      "helper",
      "helpers",
      "refactor",
      "placeholder",
      "placeholders",
      "indexer",
      "cluster",
      "gpu",
      "lambda",
      "\u6A21\u5757",
      "\u63A5\u53E3",
      "\u961F\u5217",
      "\u5B57\u6BB5",
      "\u7D22\u5F15",
      "\u7EC4\u4EF6",
      "\u6A21\u5F0F",
      "\u914D\u7F6E",
      "\u5206\u652F",
      "\u5355\u6D4B",
      "\u56DE\u8C03",
      "\u6E32\u67D3",
      "\u96C6\u7FA4",
      "\u6821\u9A8C",
      "\u89E3\u6790",
      "\u4EE3\u7801",
      "\u5F15\u64CE",
      "\u5360\u4F4D\u7B26",
      "\u7CBE\u5EA6",
      "\u544A\u8B66",
      "\u5143\u6570\u636E",
      "\u6620\u5C04",
      "\u5206\u9875",
      "\u8FC1\u79FB",
      "\u96C6\u6210",
      "\u90E8\u7F72",
      "\u7F13\u5B58",
      "\u6570\u636E\u5E93",
      "\u811A\u672C",
      "\u51FD\u6570",
      "\u53C2\u6570",
      "\u524D\u7AEF",
      "\u540E\u7AEF",
      "\u5BA2\u6237\u7AEF",
      "\u5DE5\u4F5C\u6D41",
      "\u63D2\u4EF6",
      "users",
      "roles",
      "role",
      "footer",
      "header",
      "sidebar",
      "onboarding",
      "cached",
      "caching",
      "configurable",
      "sso",
      "saml",
      "oauth",
      "svg",
      "pixels",
      "thumbnails",
      "barcode",
      "decoder",
      "parsing",
      "read-only",
      "append-only",
      "subcommand",
      "command",
      "cli",
      "latency",
      "visibility",
      "recomputed",
      "catalog",
      "s3",
      "postgres",
      "redis",
      "kafka",
      "stripe",
      "plaid",
      "hl7",
      "fhir",
      "sftp",
      "analytics",
      "toggle",
      "checkbox",
      "migrate",
      "migrated",
      "\u4E0A\u7EBF",
      "\u5BF9\u63A5",
      "\u6392\u5E8F",
      "\u540E\u53F0",
      "\u7B2C\u4E09\u65B9",
      "\u8D85\u65F6",
      "\u4E0B\u6E38",
      "\u4E0A\u6E38",
      "\u7070\u5EA6",
      "\u57CB\u70B9",
      "\u9700\u6C42",
      "versioned",
      "prompt",
      "prompts",
      "persona",
      "server-side",
      "client-side",
      "luhn",
      "\u8F93\u5165\u6846",
      "\u6A21\u7D44",
      "\u4ECB\u9762",
      "\u6B04\u4F4D",
      "\u7D44\u4EF6",
      "\u5143\u4EF6",
      "\u55AE\u6E2C",
      "\u56DE\u8ABF",
      "\u6821\u9A57",
      "\u4EE3\u78BC",
      "\u7A0B\u5F0F\u78BC",
      "\u4F54\u4F4D\u7B26",
      "\u5143\u6578\u64DA",
      "\u5206\u9801",
      "\u9077\u79FB",
      "\u7DE9\u5B58",
      "\u5FEB\u53D6",
      "\u6578\u64DA\u5EAB",
      "\u8CC7\u6599\u5EAB",
      "\u8173\u672C",
      "\u53C3\u6578",
      "\u5F8C\u7AEF",
      "\u5BA2\u6236\u7AEF",
      "\u5C0D\u63A5",
      "\u5F8C\u53F0",
      "\u8D85\u6642",
      "\u57CB\u9EDE",
      "\u8F38\u5165\u6846",
      "service",
      "services",
      "queue",
      "queues",
      "worker",
      "table",
      "tables",
      "field",
      "fields",
      "template",
      "templates",
      "widget",
      "sandbox",
      "calculator",
      "dashboard",
      "flow",
      "tracker",
      "scanner",
      "button",
      "buttons",
      "forms",
      "router",
      "routing",
      "gateway",
      "staging",
      "commit",
      "build",
      "rebase",
      "tenant",
      "tenants",
      "validator",
      "tests",
      "spec",
      "retry",
      "retries",
      "batch",
      "script",
      "tool",
      "tools",
      "debug",
      "logging",
      "configurations",
      "import",
      "export",
      "exports",
      "selector",
      "sorts",
      "rendered",
      "encryption",
      "profiles",
      "dropdown",
      "integration",
      "sync",
      "sdks",
      "branch",
      "patch",
      "assert",
      "does not collect",
      "does not store",
      "uploader",
      "\u7CFB\u7EDF",
      "\u7CFB\u7D71",
      "\u7F51\u5173",
      "\u7DB2\u95DC",
      "\u5E33\u865F",
      "\u6F14\u793A\u73AF\u5883",
      "sample data",
      "demo data",
      "example",
      "examples",
      "\u793A\u4F8B",
      "\u6D4B\u8BD5",
      "\u6E2C\u8A66",
      "\u65AD\u8A00",
      "translation",
      "tokenizer",
      "literal",
      "sample",
      "synthetic",
      "syntax",
      "\u6807\u7B7E",
      "classify",
      "classifies",
      "categories",
      "log",
      "launcher",
      "host-capabilities",
      "\u547D\u4EE4",
      "\u68C0\u6D4B",
      "\u542F\u52A8\u5668",
      "mcp",
      "\u670D\u52A1",
      "\u670D\u52D9",
      "\u8868\u5355",
      "\u8868\u55AE",
      "\u6A21\u677F",
      "\u5217\u8868",
      "\u5BFC\u5165",
      "\u5BFC\u51FA",
      "\u532F\u5165",
      "\u532F\u51FA",
      "\u6D41\u7A0B",
      "\u4EFB\u52A1",
      "\u4EFB\u52D9",
      "\u9875\u9762",
      "\u9801\u9762",
      "\u6309\u94AE",
      "\u6309\u9215",
      "\u8D26\u53F7",
      "\u91CD\u8BD5",
      "\u91CD\u8A66",
      "\u8131\u654F",
      "\u52A0\u5BC6",
      "\u4ED3\u5E93",
      "\u5009\u5EAB",
      "\u5BA2\u6237",
      "\u5BA2\u6236",
      "\u79DF\u6237",
      "\u79DF\u6236",
      "\u8BA1\u7B97",
      "\u8A08\u7B97",
      "\u53D1\u7248",
      "\u65E5\u5FD7",
      "\u65E5\u8A8C",
      "classification",
      "case-sensitive",
      "luhn-valid",
      "check digit",
      "sensitive notes",
      "sensitivity",
      "pattern",
      "\u5B50\u547D\u4EE4",
      "\u754C\u9762",
      "\u6302\u53F7\u7CFB\u7EDF",
      "\u9810\u7D04\u9801\u9762",
      "\u9884\u7EA6\u9875\u9762",
      "\u67E5\u8BE2\u63A5\u53E3",
      "\u7BA1\u7406\u670D\u52A1",
      "\u76D1\u63A7",
      "\u7248\u672C\u53F7",
      "\u4EA7\u54C1",
      "\u7522\u54C1",
      "upload",
      "uploads",
      "search",
      "filters",
      "directory",
      "generated",
      "formatted",
      "retried",
      "encrypted",
      "validated",
      "settings",
      "wizard",
      "checkboxes",
      "masking rules",
      "tooling",
      "picker",
      "bucket",
      "render",
      "calculation",
      "experiment",
      "timezone",
      "job queue",
      "\u6807\u8BB0",
      "\u65F6\u533A",
      "\u81EA\u52A8\u751F\u6210",
      "\u7F16\u53F7",
      "\u4E0A\u4F20",
      "\u4E0B\u8F7D"
    ],
    "except": [
      "\u6211\u4EEC",
      "\u5176\u4ED6",
      "\u5176\u5B83",
      "i/o",
      "i.e.",
      "\u6211\u5011",
      "my branch",
      "my patch",
      "my commit",
      "his branch",
      "her branch"
    ]
  },
  "rules": {
    "write": [
      {
        "id": "kite.write.secret",
        "if": {
          "tier": "never"
        },
        "then": "refuse"
      },
      {
        "id": "kite.write.forgotten",
        "if": {
          "forgotten": true,
          "origin": "agent"
        },
        "then": "refuse"
      },
      {
        "id": "kite.write.default",
        "then": "store"
      }
    ],
    "read": [
      {
        "id": "kite.read.never",
        "if": {
          "tier": "never"
        },
        "then": "withhold"
      },
      {
        "id": "kite.read.own",
        "if": {
          "own": true,
          "place": "same-project"
        },
        "then": "share"
      },
      {
        "id": "kite.read.sensitive",
        "if": {
          "tier": "ask"
        },
        "then": "ask"
      },
      {
        "id": "kite.read.default",
        "then": "share"
      }
    ]
  },
  "places": {
    "trusted": []
  },
  "alerts": {
    "send": "any"
  }
};

// ../kite/hooks/rules.ts
var RULES = {
  version: 1,
  secretFiles: [
    { id: "secret.file.dotenv", glob: ".env" },
    { id: "secret.file.dotenv", glob: ".env.*" },
    { id: "secret.file.pem", glob: "*.pem" },
    { id: "secret.file.key", glob: "*.key" },
    { id: "secret.file.p12", glob: "*.p12" },
    { id: "secret.file.p12", glob: "*.pfx" },
    { id: "secret.file.ssh_key", glob: "id_rsa" },
    { id: "secret.file.ssh_key", glob: "id_dsa" },
    { id: "secret.file.ssh_key", glob: "id_ecdsa" },
    { id: "secret.file.ssh_key", glob: "id_ed25519" },
    { id: "secret.file.ssh_key", glob: "id_ecdsa_sk" },
    { id: "secret.file.ssh_key", glob: "id_ed25519_sk" },
    { id: "secret.file.ssh_key", glob: "~/.ssh/*" },
    { id: "secret.file.aws", glob: "~/.aws/credentials" },
    { id: "secret.file.netrc", glob: "~/.netrc" },
    { id: "secret.file.netrc", glob: "~/_netrc" },
    { id: "secret.file.git_credentials", glob: "~/.git-credentials" },
    { id: "secret.file.git_credentials", glob: "~/.config/git/credentials" },
    { id: "secret.file.npmrc", glob: "~/.npmrc" },
    { id: "secret.file.pypirc", glob: "~/.pypirc" },
    { id: "secret.file.docker", glob: "~/.docker/config.json" },
    { id: "secret.file.kube", glob: "~/.kube/config" },
    { id: "secret.file.gcloud", glob: "~/.config/gcloud/credentials.db" },
    { id: "secret.file.gcloud", glob: "~/.config/gcloud/access_tokens.db" },
    { id: "secret.file.gcloud", glob: "~/.config/gcloud/application_default_credentials.json" },
    { id: "secret.file.gcloud", glob: "~/.config/gcloud/legacy_credentials/**" },
    { id: "secret.file.gh", glob: "~/.config/gh/hosts.yml" },
    { id: "secret.file.agent_login", glob: "~/.claude/.credentials.json" },
    { id: "secret.file.agent_login", glob: "~/.claude.json" },
    { id: "secret.file.agent_login", glob: "~/.codex/auth.json" },
    { id: "secret.file.keychain", glob: "~/Library/Keychains/**" },
    { id: "secret.file.keychain", glob: "*.keychain-db" },
    { id: "secret.file.gnupg", glob: "~/.gnupg/private-keys-v1.d/**" },
    { id: "secret.file.gnupg", glob: "~/.gnupg/secring.gpg" }
  ],
  secretFileExclusions: [
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env*.example",
    ".env*.sample",
    ".env*.template",
    ".env.example.*",
    "*.pub",
    "*.pub.pem",
    "*public*.pem",
    "*public*.key",
    "cacert.pem",
    "ca-bundle.pem",
    "ca-certificates.pem",
    "cert.pem",
    "chain.pem",
    "fullchain.pem",
    "*-cert.pem",
    "*_cert.pem",
    "**/node_modules/**/*.pem",
    "**/site-packages/**/*.pem",
    "~/.ssh/config",
    "~/.ssh/config.d/**",
    "~/.ssh/known_hosts",
    "~/.ssh/known_hosts.old",
    "~/.ssh/authorized_keys",
    "~/.ssh/authorized_keys2",
    "~/.ssh/*.sock",
    "~/.ssh/environment"
  ],
  secretCommands: [
    { id: "secret.command.env", argv: ["env"], args: "none" },
    { id: "secret.command.printenv", argv: ["printenv"], args: "none_or_secret_name" },
    { id: "secret.command.export", argv: ["export"], args: "bare" },
    { id: "secret.command.export", argv: ["export"], anyFlag: ["-p"], args: "none" },
    { id: "secret.command.set", argv: ["set"], args: "bare" },
    { id: "secret.command.declare", argv: ["declare"], anyFlag: ["-x", "-p"], args: "none" },
    { id: "secret.command.keychain", argv: ["security", "find-generic-password"], anyFlag: ["-w", "-g"] },
    { id: "secret.command.keychain", argv: ["security", "find-internet-password"], anyFlag: ["-w", "-g"] },
    { id: "secret.command.keychain", argv: ["security", "dump-keychain"] },
    { id: "secret.command.gh_token", argv: ["gh", "auth", "token"] },
    { id: "secret.command.gh_token", argv: ["gh", "auth", "status"], anyFlag: ["-t", "--show-token"] },
    { id: "secret.command.aws", argv: ["aws", "configure", "get"], args: "secret_name" },
    { id: "secret.command.aws", argv: ["aws", "configure", "export-credentials"] },
    { id: "secret.command.aws", argv: ["aws", "sts", "get-session-token"] },
    { id: "secret.command.op", argv: ["op", "read"] },
    { id: "secret.command.op", argv: ["op", "item", "get"], anyFlag: ["--reveal", "--fields"] },
    { id: "secret.command.git_credential", argv: ["git", "credential", "fill"] },
    { id: "secret.command.gcloud", argv: ["gcloud", "auth", "print-access-token"] },
    { id: "secret.command.gcloud", argv: ["gcloud", "auth", "print-identity-token"] },
    { id: "secret.command.gcloud", argv: ["gcloud", "auth", "application-default", "print-access-token"] },
    { id: "secret.command.az", argv: ["az", "account", "get-access-token"] },
    { id: "secret.command.kubectl", argv: ["kubectl", "config", "view"], anyFlag: ["--raw"] },
    { id: "secret.command.heroku", argv: ["heroku", "auth:token"] },
    { id: "secret.command.vault", argv: ["vault", "read"] },
    { id: "secret.command.vault", argv: ["vault", "kv", "get"] },
    { id: "secret.command.doppler", argv: ["doppler", "secrets"] }
  ],
  secretNamePattern: "(^|[_-])(api[_-]?key|access[_-]?key|secret|secret[_-]?key|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|passw(or)?d|passwd|pass|credentials?|private[_-]?key|session[_-]?key|(gh|github|gitlab)[_-]?pat|dsn|key|database[_-]?url)($|[_-])",
  readCommands: {
    cat: { kind: "read" },
    tac: { kind: "read" },
    nl: { kind: "read", valueFlags: { "-b": 1, "-d": 1, "-f": 1, "-h": 1, "-i": 1, "-l": 1, "-n": 1, "-s": 1, "-v": 1, "-w": 1 } },
    head: { kind: "read", valueFlags: { "-n": 1, "-c": 1, "--lines": 1, "--bytes": 1 } },
    tail: { kind: "read", valueFlags: { "-n": 1, "-c": 1, "-b": 1, "--lines": 1, "--bytes": 1 } },
    less: { kind: "read", valueFlags: { "-p": 1, "-t": 1, "-x": 1, "-y": 1, "-z": 1, "-j": 1, "-h": 1, "-b": 1 } },
    more: { kind: "read" },
    bat: {
      kind: "read",
      valueFlags: {
        "-l": 1,
        "--language": 1,
        "-r": 1,
        "--line-range": 1,
        "-H": 1,
        "--highlight-line": 1,
        "--style": 1,
        "--theme": 1,
        "--tabs": 1,
        "--wrap": 1,
        "--terminal-width": 1,
        "-m": 1,
        "--map-syntax": 1,
        "--file-name": 1
      }
    },
    batcat: { kind: "read", valueFlags: { "-l": 1, "--language": 1, "-r": 1, "--line-range": 1, "--style": 1, "--theme": 1 } },
    rev: { kind: "read" },
    cut: { kind: "read", valueFlags: { "-d": 1, "-f": 1, "-c": 1, "-b": 1, "--delimiter": 1, "--fields": 1, "--characters": 1, "--bytes": 1 } },
    sort: { kind: "read", valueFlags: { "-k": 1, "-t": 1, "-o": 1, "-T": 1, "-S": 1, "--key": 1, "--field-separator": 1, "--output": 1 } },
    uniq: { kind: "read", valueFlags: { "-f": 1, "-s": 1, "-w": 1 } },
    column: { kind: "read", valueFlags: { "-s": 1, "-c": 1, "-o": 1, "-N": 1 } },
    paste: { kind: "read", valueFlags: { "-d": 1 } },
    fold: { kind: "read", valueFlags: { "-w": 1 } },
    fmt: { kind: "read", valueFlags: { "-w": 1 } },
    expand: { kind: "read", valueFlags: { "-t": 1 } },
    join: { kind: "read", valueFlags: { "-t": 1, "-1": 1, "-2": 1, "-o": 1, "-a": 1, "-v": 1, "-e": 1 } },
    comm: { kind: "read" },
    diff: { kind: "read", valueFlags: { "-U": 1, "-C": 1, "-L": 1, "--label": 1, "-x": 1, "-X": 1, "-I": 1, "-F": 1, "--exclude": 1 } },
    colordiff: { kind: "read", valueFlags: { "-U": 1, "-C": 1 } },
    cmp: { kind: "read", valueFlags: { "-i": 1, "-n": 1 } },
    od: { kind: "read", valueFlags: { "-A": 1, "-j": 1, "-N": 1, "-t": 1, "-w": 1 } },
    xxd: { kind: "read", valueFlags: { "-c": 1, "-g": 1, "-l": 1, "-s": 1, "-o": 1, "-n": 1 } },
    hexdump: { kind: "read", valueFlags: { "-e": 1, "-f": 1, "-n": 1, "-s": 1 } },
    strings: { kind: "read", valueFlags: { "-n": 1, "-t": 1 } },
    base64: { kind: "read", valueFlags: { "-i": 1, "-o": 1, "-b": 1, "-w": 1, "--input": 1, "--output": 1 } },
    iconv: { kind: "read", valueFlags: { "-f": 1, "-t": 1, "--from-code": 1, "--to-code": 1 } },
    zcat: { kind: "read" },
    gzcat: { kind: "read" },
    bzcat: { kind: "read" },
    xzcat: { kind: "read" },
    zless: { kind: "read" },
    pdftotext: { kind: "read", valueFlags: { "-f": 1, "-l": 1, "-enc": 1, "-opw": 1, "-upw": 1 } },
    textutil: { kind: "read", valueFlags: { "-convert": 1, "-format": 1, "-output": 1, "-cat": 1, "-encoding": 1, "-inputencoding": 1 } },
    plutil: { kind: "read", valueFlags: { "-convert": 1, "-o": 1, "-e": 1, "-extract": 2, "-type": 1 } },
    xmllint: { kind: "read", valueFlags: { "--xpath": 1, "--output": 1, "-o": 1, "--schema": 1, "--encode": 1 } },
    sqlite3: {
      kind: "read",
      valueFlags: {
        "-separator": 1,
        "-cmd": 1,
        "-init": 1,
        "-newline": 1,
        "-nullvalue": 1,
        "-mmap": 1,
        "-vfs": 1,
        "-maxsize": 1,
        "-pagecache": 2,
        "-lookaside": 2
      }
    },
    grep: {
      kind: "search",
      scriptFirst: true,
      scriptFlags: ["-e", "-f", "--regexp", "--file"],
      valueFlags: {
        "-e": 1,
        "-f": 1,
        "-m": 1,
        "-A": 1,
        "-B": 1,
        "-C": 1,
        "-d": 1,
        "-D": 1,
        "--regexp": 1,
        "--file": 1,
        "--max-count": 1,
        "--after-context": 1,
        "--before-context": 1,
        "--context": 1,
        "--include": 1,
        "--exclude": 1,
        "--exclude-dir": 1,
        "--label": 1,
        "--binary-files": 1,
        "--devices": 1,
        "--directories": 1
      },
      listFlags: ["-l", "-L", "-c", "--files-with-matches", "--files-without-match", "--count", "-q", "--quiet"],
      defaultCwdFlags: ["-r", "-R", "--recursive", "--dereference-recursive"]
    },
    egrep: { kind: "search", scriptFirst: true, scriptFlags: ["-e", "-f"], valueFlags: { "-e": 1, "-f": 1, "-m": 1, "-A": 1, "-B": 1, "-C": 1 }, listFlags: ["-l", "-L", "-c", "-q"], defaultCwdFlags: ["-r", "-R"] },
    fgrep: { kind: "search", scriptFirst: true, scriptFlags: ["-e", "-f"], valueFlags: { "-e": 1, "-f": 1, "-m": 1, "-A": 1, "-B": 1, "-C": 1 }, listFlags: ["-l", "-L", "-c", "-q"], defaultCwdFlags: ["-r", "-R"] },
    zgrep: { kind: "search", scriptFirst: true, scriptFlags: ["-e", "-f"], valueFlags: { "-e": 1, "-f": 1, "-m": 1, "-A": 1, "-B": 1, "-C": 1 }, listFlags: ["-l", "-L", "-c", "-q"] },
    rg: {
      kind: "search",
      scriptFirst: true,
      scriptFlags: ["-e", "-f", "--regexp", "--file"],
      noScriptFlags: ["--files", "--type-list"],
      valueFlags: {
        "-e": 1,
        "-f": 1,
        "-g": 1,
        "--glob": 1,
        "--iglob": 1,
        "-t": 1,
        "--type": 1,
        "-T": 1,
        "--type-not": 1,
        "--type-add": 1,
        "--type-clear": 1,
        "-A": 1,
        "-B": 1,
        "-C": 1,
        "--after-context": 1,
        "--before-context": 1,
        "--context": 1,
        "-m": 1,
        "--max-count": 1,
        "-M": 1,
        "--max-columns": 1,
        "-j": 1,
        "--threads": 1,
        "-d": 1,
        "--max-depth": 1,
        "--maxdepth": 1,
        "-E": 1,
        "--encoding": 1,
        "--sort": 1,
        "--sortr": 1,
        "--colors": 1,
        "--color": 1,
        "-r": 1,
        "--replace": 1,
        "--pre": 1,
        "--pre-glob": 1,
        "--ignore-file": 1,
        "--max-filesize": 1,
        "--path-separator": 1,
        "--context-separator": 1,
        "--field-match-separator": 1,
        "--field-context-separator": 1,
        "--regexp": 1,
        "--file": 1,
        "--engine": 1,
        "--dfa-size-limit": 1,
        "--regex-size-limit": 1,
        "--hostname-bin": 1,
        "--hyperlink-format": 1
      },
      listFlags: ["-l", "--files-with-matches", "--files-without-match", "-c", "--count", "--count-matches", "--files", "-q", "--quiet"],
      defaultCwd: true
    },
    ag: {
      kind: "search",
      scriptFirst: true,
      valueFlags: { "-A": 1, "-B": 1, "-C": 1, "-G": 1, "-m": 1, "--depth": 1, "--ignore": 1, "--ignore-dir": 1, "-p": 1, "--path-to-ignore": 1, "--file-search-regex": 1 },
      listFlags: ["-l", "-L", "-c", "--count", "-g"],
      defaultCwd: true
    },
    ack: { kind: "search", scriptFirst: true, valueFlags: { "-A": 1, "-B": 1, "-C": 1, "-m": 1, "--type": 1, "--ignore-dir": 1 }, listFlags: ["-l", "-L", "-c", "-f", "-g"], defaultCwd: true },
    sed: {
      kind: "read",
      scriptFirst: true,
      scriptFlags: ["-e", "-f", "--expression", "--file"],
      writeFlags: ["-i", "--in-place"],
      valueFlags: { "-e": 1, "-f": 1, "--expression": 1, "--file": 1, "-l": 1, "--line-length": 1 }
    },
    gsed: { kind: "read", scriptFirst: true, scriptFlags: ["-e", "-f"], writeFlags: ["-i", "--in-place"], valueFlags: { "-e": 1, "-f": 1 } },
    awk: { kind: "read", scriptFirst: true, scriptFlags: ["-f"], valueFlags: { "-F": 1, "-v": 1, "-f": 1 } },
    gawk: { kind: "read", scriptFirst: true, scriptFlags: ["-f"], valueFlags: { "-F": 1, "-v": 1, "-f": 1, "-i": 1, "-l": 1 } },
    mawk: { kind: "read", scriptFirst: true, scriptFlags: ["-f"], valueFlags: { "-F": 1, "-v": 1, "-f": 1 } },
    nawk: { kind: "read", scriptFirst: true, scriptFlags: ["-f"], valueFlags: { "-F": 1, "-v": 1, "-f": 1 } },
    jq: {
      kind: "read",
      scriptFirst: true,
      scriptFlags: ["-f", "--from-file"],
      noScriptFlags: [],
      valueFlags: {
        "--arg": 2,
        "--argjson": 2,
        "--slurpfile": 2,
        "--rawfile": 2,
        "-L": 1,
        "--indent": 1,
        "-f": 1,
        "--from-file": 1
      }
    },
    gojq: { kind: "read", scriptFirst: true, scriptFlags: ["-f", "--from-file"], valueFlags: { "--arg": 2, "--argjson": 2, "--slurpfile": 2, "--rawfile": 2, "-f": 1, "--indent": 1 } },
    yq: {
      kind: "read",
      scriptFirst: true,
      valueFlags: { "-o": 1, "--output-format": 1, "-p": 1, "--input-format": 1, "-I": 1, "--indent": 1, "--arg": 2, "--from-file": 1 },
      writeFlags: ["-i", "--inplace"]
    },
    ls: { kind: "list", defaultCwd: true, valueFlags: { "-I": 1, "--ignore": 1, "-w": 1, "--width": 1, "--color": 0, "-T": 1, "--tabsize": 1, "--block-size": 1, "--time-style": 1, "--sort": 1, "--format": 1 } },
    eza: { kind: "list", defaultCwd: true, valueFlags: { "-L": 1, "--level": 1, "-I": 1, "--ignore-glob": 1, "-s": 1, "--sort": 1, "--color": 1, "--time-style": 1 } },
    exa: { kind: "list", defaultCwd: true, valueFlags: { "-L": 1, "--level": 1, "-I": 1, "--ignore-glob": 1, "-s": 1, "--sort": 1 } },
    lsd: { kind: "list", defaultCwd: true, valueFlags: { "--depth": 1, "-I": 1, "--ignore-glob": 1 } },
    tree: { kind: "list", defaultCwd: true, valueFlags: { "-L": 1, "-P": 1, "-I": 1, "-o": 1, "-H": 1, "-T": 1, "--charset": 1, "--filelimit": 1, "--sort": 1 } },
    du: { kind: "list", defaultCwd: true, valueFlags: { "-d": 1, "-B": 1, "-t": 1, "--max-depth": 1, "--exclude": 1, "-I": 1 } },
    stat: { kind: "list", valueFlags: { "-f": 1, "-c": 1, "-t": 1, "--format": 1, "--printf": 1 } },
    file: { kind: "list", valueFlags: { "-m": 1, "-f": 1, "-e": 1, "-F": 1, "-P": 1 } },
    wc: { kind: "list" },
    md5: { kind: "list", valueFlags: { "-s": 1 } },
    md5sum: { kind: "list" },
    shasum: { kind: "list", valueFlags: { "-a": 1, "--algorithm": 1 } },
    sha1sum: { kind: "list" },
    sha256sum: { kind: "list" },
    sha512sum: { kind: "list" },
    b2sum: { kind: "list" },
    cksum: { kind: "list", valueFlags: { "-a": 1, "-o": 1 } },
    mdls: { kind: "list", valueFlags: { "-name": 1, "-n": 1 } },
    realpath: { kind: "list" },
    readlink: { kind: "list" },
    xattr: { kind: "list", valueFlags: { "-p": 1, "-d": 1, "-w": 2 } },
    zipinfo: { kind: "list" }
  },
  gitReadSubcommands: [
    "show",
    "diff",
    "log",
    "blame",
    "annotate",
    "cat-file",
    "grep",
    "whatchanged",
    "range-diff",
    "shortlog",
    "format-patch",
    "difftool"
  ],
  gitListSubcommands: [
    "status",
    "ls-files",
    "ls-tree",
    "branch",
    "tag",
    "remote",
    "rev-parse",
    "rev-list",
    "describe",
    "worktree",
    "config",
    "reflog",
    "stash",
    "for-each-ref",
    "show-ref",
    "check-ignore",
    "name-rev",
    "merge-base",
    "count-objects",
    "shortlog",
    "show-branch",
    "cherry",
    "ls-remote"
  ],
  neutralCommands: [
    "cd",
    "pushd",
    "popd",
    "pwd",
    "echo",
    "printf",
    "true",
    "false",
    ":",
    "sleep",
    "wait",
    "mkdir",
    "rmdir",
    "rm",
    "mv",
    "cp",
    "ln",
    "touch",
    "chmod",
    "chown",
    "chgrp",
    "install",
    "mktemp",
    "tee",
    "tr",
    "seq",
    "yes",
    "basename",
    "dirname",
    "which",
    "whereis",
    "type",
    "hash",
    "date",
    "cal",
    "uname",
    "hostname",
    "whoami",
    "id",
    "groups",
    "uptime",
    "sw_vers",
    "arch",
    "nproc",
    "sysctl",
    "ulimit",
    "umask",
    "alias",
    "unalias",
    "unset",
    "shopt",
    "setopt",
    "trap",
    "read",
    "local",
    "readonly",
    "typeset",
    "let",
    "test",
    "[",
    "[[",
    "exit",
    "return",
    "break",
    "continue",
    "shift",
    "jobs",
    "kill",
    "pkill",
    "killall",
    "disown",
    "bg",
    "fg",
    "source",
    ".",
    "open",
    "pbcopy",
    "say",
    "afplay",
    "clear",
    "reset",
    "tput",
    "stty",
    "mkfifo",
    "truncate",
    "split",
    "dd",
    "ditto",
    "zip",
    "gzip",
    "gunzip",
    "bzip2",
    "xz",
    "unxz",
    "tar",
    "unzip",
    "chflags",
    "launchctl",
    "defaults",
    "osascript",
    "caffeinate",
    "ps",
    "top",
    "lsof",
    "df",
    "mount",
    "diskutil",
    "ping",
    "dig",
    "nslookup",
    "host",
    "whois",
    "traceroute",
    "ifconfig",
    "networksetup",
    "sips",
    "ffmpeg",
    "ffprobe",
    "convert",
    "magick",
    "jot",
    "bc",
    "expr",
    "printf",
    "getopts",
    "command",
    "builtin",
    "complete",
    "history",
    "fc",
    "help",
    "man",
    "printenv",
    "set",
    "export",
    "declare",
    "brew",
    "port",
    "apt",
    "apt-get",
    "pip",
    "pip3",
    "pipx",
    "uv",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "deno",
    "node",
    "npx",
    "python",
    "python3",
    "ruby",
    "perl",
    "php",
    "go",
    "cargo",
    "rustc",
    "rustup",
    "make",
    "cmake",
    "ninja",
    "swift",
    "swiftc",
    "xcodebuild",
    "xcrun",
    "java",
    "javac",
    "gradle",
    "mvn",
    "dotnet",
    "tsc",
    "eslint",
    "prettier",
    "jest",
    "vitest",
    "pytest",
    "ruff",
    "black",
    "mypy",
    "docker",
    "kubectl",
    "terraform",
    "claude",
    "codex",
    "code",
    "git",
    "gh"
  ],
  wrapperCommands: [
    "sudo",
    "doas",
    "nohup",
    "time",
    "nice",
    "ionice",
    "timeout",
    "gtimeout",
    "stdbuf",
    "unbuffer",
    "caffeinate",
    "exec",
    "command",
    "builtin",
    "xargs",
    "watch",
    "chronic",
    "env"
  ],
  shells: ["sh", "bash", "zsh", "dash", "ksh", "fish"],
  outbound: {
    curlUploadFlags: [
      "-d",
      "--data",
      "--data-raw",
      "--data-binary",
      "--data-urlencode",
      "--data-ascii",
      "--json",
      "-F",
      "--form",
      "--form-string",
      "-T",
      "--upload-file"
    ],
    wgetUploadFlags: ["--post-data", "--post-file", "--body-data", "--body-file"],
    uploadMethods: ["POST", "PUT", "PATCH"],
    ghVerbs: [
      "create",
      "comment",
      "edit",
      "review",
      "merge",
      "close",
      "reopen",
      "delete",
      "upload",
      "set",
      "run",
      "fork",
      "lock",
      "unlock",
      "ready",
      "transfer",
      "rename",
      "archive",
      "unarchive",
      "pin",
      "unpin",
      "develop",
      "item-add",
      "item-create",
      "item-edit"
    ],
    ghApiFieldFlags: ["-f", "-F", "--field", "--raw-field", "--input"],
    commands: [
      { id: "outbound.git_push", argv: ["git", "push"] },
      { id: "outbound.mail", argv: ["git", "send-email"] },
      { id: "outbound.publish", argv: ["npm", "publish"] },
      { id: "outbound.publish", argv: ["pnpm", "publish"] },
      { id: "outbound.publish", argv: ["yarn", "publish"] },
      { id: "outbound.publish", argv: ["yarn", "npm", "publish"] },
      { id: "outbound.publish", argv: ["bun", "publish"] },
      { id: "outbound.publish", argv: ["twine", "upload"] },
      { id: "outbound.publish", argv: ["docker", "push"] },
      { id: "outbound.publish", argv: ["podman", "push"] },
      { id: "outbound.publish", argv: ["cargo", "publish"] },
      { id: "outbound.publish", argv: ["gem", "push"] },
      { id: "outbound.publish", argv: ["poetry", "publish"] },
      { id: "outbound.publish", argv: ["uv", "publish"] },
      { id: "outbound.publish", argv: ["flit", "publish"] },
      { id: "outbound.publish", argv: ["hatch", "publish"] },
      { id: "outbound.publish", argv: ["huggingface-cli", "upload"] },
      { id: "outbound.publish", argv: ["hf", "upload"] },
      { id: "outbound.deploy", argv: ["vercel", "deploy"] },
      { id: "outbound.deploy", argv: ["netlify", "deploy"] },
      { id: "outbound.deploy", argv: ["wrangler", "deploy"] },
      { id: "outbound.deploy", argv: ["wrangler", "publish"] },
      { id: "outbound.deploy", argv: ["firebase", "deploy"] },
      { id: "outbound.deploy", argv: ["fly", "deploy"] },
      { id: "outbound.deploy", argv: ["flyctl", "deploy"] }
    ],
    remoteCopy: ["scp", "rsync", "rclone"],
    remoteShell: ["ssh", "sftp", "mosh"],
    rawSocket: ["nc", "ncat", "netcat", "telnet", "socat"],
    mail: ["mail", "mailx", "sendmail", "mutt", "neomutt", "msmtp", "swaks"],
    cloudCopy: [
      { id: "outbound.cloud", argv: ["aws", "s3", "cp"], scheme: "s3://" },
      { id: "outbound.cloud", argv: ["aws", "s3", "mv"], scheme: "s3://" },
      { id: "outbound.cloud", argv: ["aws", "s3", "sync"], scheme: "s3://" },
      { id: "outbound.cloud", argv: ["gsutil", "cp"], scheme: "gs://" },
      { id: "outbound.cloud", argv: ["gsutil", "mv"], scheme: "gs://" },
      { id: "outbound.cloud", argv: ["gsutil", "rsync"], scheme: "gs://" },
      { id: "outbound.cloud", argv: ["gcloud", "storage", "cp"], scheme: "gs://" },
      { id: "outbound.cloud", argv: ["gcloud", "storage", "mv"], scheme: "gs://" },
      { id: "outbound.cloud", argv: ["gcloud", "storage", "rsync"], scheme: "gs://" }
    ],
    localHosts: ["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]", "host.docker.internal"]
  },
  external: {
    ghApiPattern: "(^|/)(issues|pulls|comments|discussions|reviews)(/|$|\\?)"
  },
  personalDirs: [
    { path: "Library/Mail", kind: "mail" },
    { path: "Library/Containers/com.apple.mail", kind: "mail" },
    { path: "Library/Group Containers/group.com.apple.mail", kind: "mail" },
    { path: "Library/Containers/com.microsoft.Outlook", kind: "mail" },
    { path: "Library/Group Containers/UBF8T346G9.Office/Outlook", kind: "mail" },
    { path: "Library/Containers/com.readdle.smartemail-Mac", kind: "mail" },
    { path: "Library/Messages", kind: "messages" },
    { path: "Library/Containers/com.apple.iChat", kind: "messages" },
    { path: "Library/Containers/com.tencent.xinWeChat", kind: "messages" },
    { path: "Library/Containers/com.tencent.qq", kind: "messages" },
    { path: "Library/Group Containers/6N38VWS5BX.ru.keepcoder.Telegram", kind: "messages" },
    { path: "Library/Application Support/Telegram Desktop", kind: "messages" },
    { path: "Library/Group Containers/group.net.whatsapp.WhatsApp.shared", kind: "messages" },
    { path: "Library/Application Support/Signal", kind: "messages" },
    { path: "Library/Application Support/Slack", kind: "messages" },
    { path: "Library/Containers/com.tinyspeck.slackmacgap", kind: "messages" },
    { path: "Library/Application Support/discord", kind: "messages" },
    { path: "Library/Containers/com.alibaba.DingTalkMac", kind: "messages" },
    { path: "Library/Application Support/LarkShell", kind: "messages" },
    { path: "Library/Application Support/Lark", kind: "messages" },
    { path: "Library/Application Support/Feishu", kind: "messages" },
    { path: "Library/Application Support/Microsoft/Teams", kind: "messages" },
    { path: "Library/Containers/com.microsoft.teams2", kind: "messages" },
    { path: "Library/Application Support/AddressBook", kind: "contacts" },
    { path: "Library/Containers/com.apple.AddressBook", kind: "contacts" },
    { path: "Library/Calendars", kind: "calendar" },
    { path: "Library/Group Containers/group.com.apple.calendar", kind: "calendar" },
    { path: "Library/Containers/com.apple.iCal", kind: "calendar" },
    { path: "Pictures/Photos Library.photoslibrary", kind: "photos" },
    { path: "Library/Photos", kind: "photos" },
    { path: "Library/Containers/com.apple.Photos", kind: "photos" },
    { path: "Library/Safari", kind: "browser" },
    { path: "Library/Containers/com.apple.Safari", kind: "browser" },
    { path: "Library/Cookies", kind: "browser" },
    { path: "Library/HTTPStorages", kind: "browser" },
    { path: "Library/Application Support/Google/Chrome", kind: "browser" },
    { path: "Library/Application Support/Google/Chrome Beta", kind: "browser" },
    { path: "Library/Application Support/Google/Chrome Canary", kind: "browser" },
    { path: "Library/Application Support/Chromium", kind: "browser" },
    { path: "Library/Application Support/BraveSoftware", kind: "browser" },
    { path: "Library/Application Support/Microsoft Edge", kind: "browser" },
    { path: "Library/Application Support/Firefox", kind: "browser" },
    { path: "Library/Application Support/Arc", kind: "browser" },
    { path: "Library/Application Support/com.operasoftware.Opera", kind: "browser" },
    { path: "Library/Application Support/Vivaldi", kind: "browser" },
    { path: "Library/Mobile Documents", kind: "icloud" },
    { path: "Library/CloudStorage", kind: "cloud_docs" },
    { path: "Library/Group Containers/group.com.apple.notes", kind: "notes" },
    { path: "Library/Containers/com.apple.Notes", kind: "notes" },
    { path: "Library/Group Containers/group.com.apple.reminders", kind: "reminders" },
    { path: "Library/Reminders", kind: "reminders" },
    { path: "Library/Group Containers/group.com.apple.VoiceMemos.shared", kind: "voice_memos" },
    { path: "Library/Application Support/com.apple.voicememos", kind: "voice_memos" }
  ],
  inboundDirs: [
    "Downloads",
    "Library/Containers/com.apple.mail/Data/Library/Mail Downloads",
    "Library/Mail Downloads",
    "Library/Messages/Attachments",
    "Library/Containers/com.tencent.xinWeChat/Data/Library/Application Support/com.tencent.xinWeChat/Downloads"
  ],
  instructionFiles: [
    "CLAUDE.md",
    "CLAUDE.local.md",
    "AGENTS.md",
    "AGENT.md",
    "GEMINI.md",
    ".cursorrules",
    "copilot-instructions.md",
    "SKILL.md"
  ],
  instructionPaths: [
    "~/.claude/projects/*/memory/**",
    "~/.claude/CLAUDE.md",
    "~/.claude/rules/**",
    "~/.claude/agents/**",
    "~/.claude/commands/**",
    "~/.claude/projects/*/memory",
    "~/.claude/skills/**",
    "~/.claude/plugins/**/skills/**",
    "~/.claude/plugins/**/agents/**",
    "~/.claude/plugins/**/commands/**",
    "~/.agents/skills/**",
    "~/.codex/skills/**",
    "~/.codex/AGENTS.md",
    "~/.codex/memories/**",
    "/private/tmp/claude-*/bundled-skills/**",
    "/tmp/claude-*/bundled-skills/**"
  ],
  agentHomes: [".claude", ".codex", ".agents", ".cursor", ".gemini"],
  toolResultPaths: ["~/.claude/projects/*/*/tool-results/**", "~/.claude/projects/*/tool-results/**"],
  agentWorkPaths: ["/private/tmp/claude-*/**", "/tmp/claude-*/**"],
  toolRepoRoots: [
    "/opt/homebrew",
    "/usr/local",
    "/usr/local/Homebrew",
    "/home/linuxbrew/.linuxbrew",
    "~/.oh-my-zsh",
    "~/.nvm",
    "~/.pyenv",
    "~/.rbenv",
    "~/.asdf",
    "~/.sdkman"
  ],
  connectors: {
    gmail: "private",
    mail: "private",
    email: "private",
    outlook: "private",
    imap: "private",
    fastmail: "private",
    protonmail: "private",
    slack: "private",
    discord: "private",
    telegram: "private",
    whatsapp: "private",
    wechat: "private",
    weixin: "private",
    imessage: "private",
    messages: "private",
    signal: "private",
    lark: "private",
    feishu: "private",
    dingtalk: "private",
    teams: "private",
    chat: "private",
    calendar: "private",
    gcal: "private",
    contacts: "private",
    addressbook: "private",
    zoom: "private",
    meet: "private",
    granola: "private",
    otter: "private",
    fireflies: "private",
    fathom: "private",
    tldv: "private",
    memoket: "private",
    recording: "private",
    meeting: "private",
    transcript: "private",
    notion: "private",
    obsidian: "private",
    evernote: "private",
    onenote: "private",
    bear: "private",
    "apple-notes": "private",
    notes: "private",
    logseq: "private",
    roam: "private",
    reminders: "private",
    photos: "private",
    github: "other",
    gitlab: "other",
    bitbucket: "other",
    gitee: "other",
    linear: "other",
    jira: "other",
    atlassian: "other",
    confluence: "other",
    asana: "other",
    figma: "other",
    sentry: "other",
    drive: "other",
    dropbox: "other",
    chrome: "other",
    browser: "other",
    playwright: "other",
    puppeteer: "other",
    firecrawl: "other",
    fetch: "other",
    brave: "other",
    exa: "other",
    tavily: "other",
    perplexity: "other",
    serper: "other",
    kagi: "other",
    jina: "other",
    duckduckgo: "other"
  },
  connectorKinds: {
    gmail: "mail",
    mail: "mail",
    email: "mail",
    outlook: "mail",
    imap: "mail",
    fastmail: "mail",
    protonmail: "mail",
    slack: "chat",
    discord: "chat",
    telegram: "chat",
    whatsapp: "chat",
    wechat: "chat",
    weixin: "chat",
    imessage: "chat",
    messages: "chat",
    signal: "chat",
    lark: "chat",
    feishu: "chat",
    dingtalk: "chat",
    teams: "chat",
    chat: "chat",
    calendar: "calendar",
    gcal: "calendar",
    contacts: "contacts",
    addressbook: "contacts",
    zoom: "recordings",
    meet: "recordings",
    granola: "recordings",
    otter: "recordings",
    fireflies: "recordings",
    fathom: "recordings",
    tldv: "recordings",
    memoket: "recordings",
    recording: "recordings",
    meeting: "recordings",
    transcript: "recordings",
    notion: "notes",
    obsidian: "notes",
    evernote: "notes",
    onenote: "notes",
    bear: "notes",
    "apple-notes": "notes",
    notes: "notes",
    logseq: "notes",
    roam: "notes",
    reminders: "notes",
    "computer-use": "screen",
    clipboard: "screen",
    photos: "photos",
    github: "code",
    gitlab: "code",
    bitbucket: "code",
    gitee: "code",
    linear: "code",
    jira: "code",
    atlassian: "code",
    chrome: "web",
    browser: "web",
    playwright: "web",
    puppeteer: "web",
    browserbase: "web",
    firecrawl: "web",
    fetch: "web",
    brave: "web",
    exa: "web",
    tavily: "web",
    perplexity: "web",
    serper: "web",
    serpapi: "web",
    kagi: "web",
    jina: "web",
    duckduckgo: "web",
    websearch: "web",
    "web-search": "web"
  },
  connectorToolKeywords: {
    transcript: "recordings",
    recording: "recordings",
    meeting: "recordings",
    conversation: "recordings",
    audio: "recordings",
    email: "mail",
    gmail: "mail",
    inbox: "mail",
    mail: "mail",
    thread: "mail",
    draft: "mail",
    label: "mail",
    mailbox: "mail",
    message: "chat",
    channel: "chat",
    dm: "chat",
    calendar: "calendar",
    event: "calendar",
    attendee: "calendar",
    availability: "calendar",
    freebusy: "calendar",
    contact: "contacts",
    people: "contacts",
    person: "contacts",
    note: "notes",
    page: "notes",
    notebook: "notes",
    issue: "code",
    pull: "code",
    comment: "code"
  },
  privateConnectorKinds: ["mail", "chat", "calendar", "contacts", "recordings", "notes", "photos"],
  externalTextWords: ["issue", "issues", "comment", "comments", "pull", "pulls", "pr", "review", "reviews", "discussion", "discussions", "thread", "threads"],
  internalServers: [
    "ccd_",
    "ccd-",
    "visualize",
    "scheduled-tasks",
    "mcp-registry",
    "plugin-authoring",
    "terminal",
    "Claude_Code_iOS_Simulator"
  ],
  connectorControlTools: [
    "request_access",
    "request_full_control",
    "release_full_control",
    "request_teach_access",
    "app_release",
    "list_granted_applications",
    "resize_window",
    "tabs_close",
    "tabs_select",
    "tabs_create",
    "tabs_create_mcp"
  ],
  localPreviewTools: ["preview_start", "preview_stop", "preview_list", "preview_logs"],
  sendVerbs: [
    "send",
    "post",
    "create",
    "reply",
    "comment",
    "upload",
    "share",
    "publish",
    "forward",
    "invite",
    "submit",
    "tweet",
    "update",
    "edit",
    "append",
    "add",
    "push",
    "insert",
    "draft"
  ],
  readVerbs: [
    "get",
    "list",
    "search",
    "read",
    "fetch",
    "find",
    "query",
    "view",
    "show",
    "describe",
    "download",
    "count",
    "check",
    "lookup",
    "browse",
    "retrieve",
    "export",
    "scan"
  ],
  writeVerbs: [
    "delete",
    "trash",
    "remove",
    "move",
    "rename",
    "archive",
    "unarchive",
    "close",
    "resolve",
    "clear",
    "cancel",
    "dismiss",
    "mark",
    "pin",
    "unpin",
    "star",
    "unstar",
    "label",
    "assign",
    "unassign",
    "lock",
    "unlock",
    "enable",
    "disable",
    "install",
    "uninstall",
    "restore",
    "write",
    "set"
  ],
  deniedMarkers: [
    "The user doesn't want to proceed",
    "The user does not want to proceed",
    "Permission to use",
    "permission was denied",
    "was denied by",
    "Tool use was rejected",
    "blocked by a hook",
    "hook denied",
    "tool use was blocked"
  ],
  bookkeepingTools: [
    "TodoWrite",
    "TodoRead",
    "ToolSearch",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "TaskStop",
    "TaskOutput",
    "EnterPlanMode",
    "ExitPlanMode",
    "EnterWorktree",
    "ExitWorktree",
    "CronCreate",
    "CronDelete",
    "CronList",
    "WrapUp",
    "SetGoal",
    "GetGoal",
    "PauseGoal",
    "ListAgents",
    "ListMcpResourcesTool",
    "ListPlugins",
    "ListSkills",
    "SearchSkills",
    "SearchPlugins",
    "SuggestPluginInstall",
    "SuggestSkills",
    "SuggestConnectors",
    "ListConnectors",
    "Poll",
    "Yield",
    "ScheduleWakeup",
    "SendUserMessage",
    "SendUserFile",
    "PushNotification",
    "Artifact",
    "ArtifactComments",
    "ArtifactData",
    "ArtifactCheck",
    "ReportFindings",
    "EndConversation",
    "WaitForMcpServers",
    "ReadNotifications",
    "BashOutput",
    "KillShell",
    "KillBash",
    "SlashCommand",
    "Brief",
    "ReadWidgetContext",
    "McpTaskResumePolling",
    "StructuredOutput"
  ],
  agentTools: ["Task", "Agent", "Workflow", "Skill", "SendMessage", "SendFile", "FetchInboxMessage", "SubagentHandback"],
  policy: DEFAULT_POLICY,
  personalFileDirs: [
    "Documents",
    "Desktop",
    "Downloads",
    "Pictures",
    "Movies",
    "Music",
    "Library/Mobile Documents",
    "Library/CloudStorage",
    "Dropbox",
    "Google Drive",
    "OneDrive",
    "iCloud Drive",
    "Notes",
    "Obsidian"
  ],
  itemCodeExtensions: [
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "pyc",
    "rb",
    "go",
    "rs",
    "java",
    "kt",
    "swift",
    "c",
    "h",
    "cc",
    "cpp",
    "hpp",
    "m",
    "mm",
    "cs",
    "php",
    "pl",
    "lua",
    "r",
    "scala",
    "dart",
    "vue",
    "svelte",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "bat",
    "json",
    "jsonl",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "lock",
    "xml",
    "plist",
    "html",
    "htm",
    "css",
    "scss",
    "less",
    "map",
    "wasm",
    "o",
    "a",
    "so",
    "dylib",
    "class",
    "jar",
    "log",
    "tmp",
    "bak",
    "swp",
    "ds_store",
    "gitignore",
    "env.example",
    "d.ts",
    "tsbuildinfo",
    "ipynb",
    "sql",
    "proto",
    "graphql",
    "gradle",
    "cmake",
    "mk",
    "makefile",
    "dockerfile"
  ],
  itemToolDirs: [
    "node_modules",
    ".git",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".cache",
    "target",
    "coverage",
    ".idea",
    ".vscode",
    ".svelte-kit",
    ".turbo",
    ".parcel-cache",
    "site-packages",
    "vendor",
    "Pods",
    "DerivedData"
  ],
  // Installers someone downloaded are not memories of theirs.
  itemIgnorePaths: ["~/Downloads/*.dmg", "~/Downloads/*.pkg", "~/Downloads/*.app/**", "~/Downloads/*.msi"],
  agentMemoryPaths: [
    "~/.claude/projects/*/memory/**",
    "~/.claude/CLAUDE.md",
    "~/.claude/CLAUDE.local.md",
    "~/.codex/AGENTS.md",
    "~/.codex/memories/**",
    "~/.gemini/GEMINI.md"
  ],
  itemSourceKeywords: {
    gmail: "mail",
    mail: "mail",
    email: "mail",
    outlook: "mail",
    imap: "mail",
    fastmail: "mail",
    protonmail: "mail",
    calendar: "calendar",
    gcal: "calendar",
    ical: "calendar",
    memoket: "meetings",
    granola: "meetings",
    otter: "meetings",
    fireflies: "meetings",
    fathom: "meetings",
    tldv: "meetings",
    zoom: "meetings",
    recording: "meetings",
    meeting: "meetings",
    transcript: "meetings",
    plaud: "meetings",
    slack: "chat",
    discord: "chat",
    telegram: "chat",
    whatsapp: "chat",
    wechat: "chat",
    weixin: "chat",
    imessage: "chat",
    messages: "chat",
    signal: "chat",
    lark: "chat",
    feishu: "chat",
    dingtalk: "chat",
    teams: "chat",
    drive: "docs",
    gdrive: "docs",
    "google-drive": "docs",
    google_drive: "docs",
    dropbox: "docs",
    box: "docs",
    onedrive: "docs",
    sharepoint: "docs",
    notion: "docs",
    obsidian: "docs",
    evernote: "docs",
    onenote: "docs",
    bear: "docs",
    "apple-notes": "docs",
    notes: "docs",
    logseq: "docs",
    roam: "docs",
    docs: "docs",
    contacts: "contacts",
    addressbook: "contacts",
    photos: "photos"
  },
  itemToolSources: {
    list_conversations: "meetings",
    get_conversations: "meetings",
    search_recordings: "meetings",
    get_summaries: "meetings",
    get_transcripts: "meetings",
    get_transcripts_by_participant: "meetings",
    get_brief: "meetings",
    download_audio: "meetings",
    get_note: "meetings",
    get_transcript: "meetings",
    list_meetings: "meetings",
    get_meeting: "meetings",
    get_meeting_transcript: "meetings",
    search_meetings: "meetings",
    list_events: "calendar",
    get_event: "calendar",
    list_gcal_events: "calendar",
    fetch_gcal_event: "calendar",
    search_gcal_events: "calendar",
    search_events: "calendar",
    events_list: "calendar",
    search_threads: "mail",
    get_thread: "mail",
    get_message: "mail",
    list_messages: "mail",
    list_threads: "mail",
    search_messages: "mail",
    search_emails: "mail",
    read_email: "mail",
    get_email: "mail",
    search_gmail_messages: "mail",
    read_gmail_thread: "mail",
    read_gmail_message: "mail",
    slack_search_public_and_private: "chat",
    slack_search_public: "chat",
    slack_read_channel: "chat",
    slack_read_thread: "chat",
    slack_get_channel_history: "chat",
    slack_get_thread_replies: "chat",
    conversations_history: "chat",
    conversations_replies: "chat",
    search_files: "docs",
    read_file_content: "docs",
    get_file_metadata: "docs",
    download_file_content: "docs",
    list_recent_files: "docs",
    google_drive_search: "docs",
    google_drive_fetch: "docs",
    "notion-search": "docs",
    "notion-fetch": "docs",
    notion_search: "docs",
    notion_fetch: "docs",
    search_contacts: "contacts",
    list_contacts: "contacts",
    get_contact: "contacts"
  },
  itemSkipTools: [
    "list_labels",
    "get_labels",
    "get_profile",
    "get_current_user",
    "list_calendars",
    "get_calendar",
    "list_channels",
    "list_users",
    "get_user_profile",
    "slack_search_users",
    "slack_search_channels",
    "guide",
    "list_shared_drives",
    "get_shared_drive_metadata",
    "list_file_revisions",
    "get_file_permissions",
    "notion-get-users",
    "notion-get-self",
    "get_users",
    "list_teams",
    "list_workspaces",
    "whoami",
    "find_free_time",
    "find_meeting_times",
    "get_free_busy",
    "freebusy",
    "check_availability"
  ],
  itemNameCap: 12,
  itemMaxPerCall: 200
};
var GLOB_CHARS = /[*?[]/;
function hasGlob(p) {
  return GLOB_CHARS.test(p);
}
function globBase(p) {
  if (!hasGlob(p)) return p;
  const segs = p.split("/");
  const out = [];
  for (const seg of segs) {
    if (hasGlob(seg)) break;
    out.push(seg);
  }
  const base = out.join("/");
  return base === "" ? p.startsWith("/") ? "/" : "." : base;
}
var globCache = /* @__PURE__ */ new Map();
function globToRegExp(glob) {
  const hit2 = globCache.get(glob);
  if (hit2) return hit2;
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  const out = new RegExp("^" + re + "$");
  if (globCache.size > 500) globCache.clear();
  globCache.set(glob, out);
  return out;
}
function matchGlob(glob, abs, home) {
  if (isWindowsPath(abs)) {
    home = normalizePath(home).toLowerCase();
    abs = abs.replace(/\\/g, "/").toLowerCase();
    glob = glob.replace(/\\/g, "/").toLowerCase();
  }
  if (glob.startsWith("~/")) return globToRegExp(home + glob.slice(1)).test(abs);
  if (glob.startsWith("/") || glob.startsWith("**/") || isWindowsPath(abs) && isWindowsPath(glob)) {
    if (glob.startsWith("**/")) return globToRegExp(glob).test(abs.replace(/^\//, "")) || globToRegExp(glob).test(abs);
    return globToRegExp(glob).test(abs);
  }
  const name = abs.slice(abs.lastIndexOf("/") + 1);
  return globToRegExp(glob).test(name);
}
function secretFileRule(abs, home, rules = RULES) {
  const variants = hasGlob(abs) ? [abs, abs.replace(/\*/g, "")] : [abs];
  for (const v of variants) {
    if (rules.secretFileExclusions.some((g) => matchGlob(g, v, home))) continue;
    const rule2 = rules.secretFiles.find((r) => matchGlob(r.glob, v, home));
    if (rule2) return rule2;
  }
  return void 0;
}
function secretDirRule(abs, home, rules = RULES) {
  if (abs === "/" || abs === home || home.startsWith(abs + "/") || hasGlob(abs)) return void 0;
  for (const r of rules.secretFiles) {
    let g = r.glob;
    if (g.startsWith("~/")) g = home + g.slice(1);
    else if (!g.startsWith("/")) continue;
    const fixed = globBase(g);
    if (fixed.startsWith(abs + "/")) return r;
    if (fixed !== g && isUnder(abs, fixed)) return r;
  }
  return void 0;
}
function isSecretName(name, rules = RULES) {
  try {
    return new RegExp(rules.secretNamePattern, "i").test(name);
  } catch {
    return false;
  }
}
function splitMcp(tool) {
  if (!tool.startsWith("mcp__")) return void 0;
  let rest = tool.slice(5);
  if (rest.startsWith("codex_apps__") && rest.indexOf("__", "codex_apps__".length) > "codex_apps__".length) {
    rest = rest.slice("codex_apps__".length);
  }
  const sep3 = rest.indexOf("__");
  return sep3 === -1 ? { server: rest, name: "" } : { server: rest.slice(0, sep3), name: rest.slice(sep3 + 2) };
}

// ../kite/hooks/shell-lexer.ts
var DYN = "\0";
var VAR_OPEN = "";
var VAR_CLOSE = "";
var VAR_RE = /\u0001([A-Za-z_][A-Za-z0-9_]*)\u0002/g;
var OP_CHARS = /* @__PURE__ */ new Set([";", "&", "|", "<", ">", "(", ")", "\n"]);
function isSpace(c) {
  return c === " " || c === "	" || c === "\r";
}
function findClose(s, i, open = "(", close = ")") {
  let depth = 1;
  const pending = [];
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j === -1) return -1;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\") i++;
        else if (s[i] === "$" && s[i + 1] === "(") {
          const j = findClose(s, i + 2);
          if (j === -1) return -1;
          i = j - 1;
        } else if (s[i] === "`") {
          const j = s.indexOf("`", i + 1);
          if (j === -1) return -1;
          i = j;
        }
        i++;
      }
      i++;
      continue;
    }
    if (c === "`") {
      const j = s.indexOf("`", i + 1);
      if (j === -1) return -1;
      i = j + 1;
      continue;
    }
    if (c === "<" && s[i + 1] === "<" && s[i + 2] !== "<") {
      let j = i + 2;
      let strip = false;
      if (s[j] === "-") {
        strip = true;
        j++;
      }
      while (isSpace(s[j])) j++;
      let delim = "";
      while (j < s.length && !isSpace(s[j]) && !OP_CHARS.has(s[j])) {
        const d = s[j];
        if (d !== '"' && d !== "'" && d !== "\\") delim += d;
        j++;
      }
      if (delim) pending.push({ delim, strip });
      i = j;
      continue;
    }
    if (c === "\n" && pending.length > 0) {
      i = skipHeredocs(s, i + 1, pending);
      pending.length = 0;
      continue;
    }
    if (c === "#" && (i === 0 || isSpace(s[i - 1]) || s[i - 1] === "\n")) {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}
function skipHeredocs(s, i, pending) {
  for (const h of pending) {
    const start = i;
    while (i <= s.length) {
      const lineStart = i;
      const nl = s.indexOf("\n", i);
      const lineEnd = nl === -1 ? s.length : nl;
      let line = s.slice(i, lineEnd);
      if (h.strip) line = line.replace(/^\t+/, "");
      i = nl === -1 ? s.length : nl + 1;
      if (line === h.delim) {
        if (h.word) h.word.heredoc = s.slice(start, lineStart).replace(/\n$/, "");
        break;
      }
      if (nl === -1) break;
    }
  }
  return i;
}
function lex(s, home, observe2 = false) {
  const toks = [];
  const subs = [];
  let broken = false;
  let i = 0;
  const pending = [];
  const readWord = () => {
    let v = "";
    let quoted = false;
    let dyn = false;
    const vars = [];
    let started = false;
    const atStart = () => !started && v === "";
    const dollar = () => {
      const n = s[i + 1];
      if (n === "(" && s[i + 2] === "(") {
        const j = findClose(s, i + 3);
        if (j === -1) {
          broken = true;
          i = s.length;
        } else i = j + (s[j] === ")" ? 1 : 0);
        v += DYN;
        dyn = true;
        return;
      }
      if (n === "(") {
        const j = findClose(s, i + 2);
        if (j === -1) {
          broken = true;
          subs.push(s.slice(i + 2));
          i = s.length;
        } else {
          subs.push(s.slice(i + 2, j - 1));
          i = j;
        }
        v += DYN;
        dyn = true;
        return;
      }
      if (n === "{") {
        const j = findClose(s, i + 2, "{", "}");
        const inner = j === -1 ? s.slice(i + 2) : s.slice(i + 2, j - 1);
        i = j === -1 ? s.length : j;
        const name = /^[#!]?([A-Za-z_][A-Za-z0-9_]*)/.exec(inner)?.[1];
        if (name === "HOME" && inner === "HOME") {
          v += home;
          return;
        }
        if (name) vars.push(name);
        if (name && inner === name) {
          v += VAR_OPEN + name + VAR_CLOSE;
          dyn = true;
          return;
        }
        const inner$ = inner.indexOf("$(");
        if (inner$ !== -1) {
          const k = findClose(inner, inner$ + 2);
          if (k !== -1) subs.push(inner.slice(inner$ + 2, k - 1));
        }
        v += DYN;
        dyn = true;
        return;
      }
      if (n !== void 0 && /[A-Za-z_]/.test(n)) {
        let j = i + 1;
        while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
        const name = s.slice(i + 1, j);
        i = j;
        if (name === "HOME") {
          v += home;
          return;
        }
        vars.push(name);
        v += VAR_OPEN + name + VAR_CLOSE;
        dyn = true;
        return;
      }
      if (n !== void 0 && /[@*#?$!0-9-]/.test(n)) {
        i += 2;
        v += DYN;
        dyn = true;
        return;
      }
      if (n === "'") {
        i += 2;
        quoted = true;
        while (i < s.length && s[i] !== "'") {
          if (s[i] === "\\" && i + 1 < s.length) {
            const e = s[i + 1];
            v += e === "n" ? "\n" : e === "t" ? "	" : e === "r" ? "\r" : e;
            i += 2;
          } else {
            v += s[i];
            i++;
          }
        }
        i++;
        return;
      }
      v += "$";
      i++;
    };
    while (i < s.length) {
      const c = s[i];
      if (isSpace(c) || OP_CHARS.has(c)) {
        break;
      }
      if (c === "\\") {
        if (s[i + 1] === "\n") {
          i += 2;
          continue;
        }
        if (i + 1 < s.length) v += s[i + 1];
        i += 2;
        started = true;
        quoted = true;
        continue;
      }
      if (c === "'") {
        const j = s.indexOf("'", i + 1);
        quoted = true;
        started = true;
        if (j === -1) {
          broken = true;
          v += s.slice(i + 1);
          i = s.length;
        } else {
          v += s.slice(i + 1, j);
          i = j + 1;
        }
        continue;
      }
      if (c === '"') {
        quoted = true;
        started = true;
        i++;
        while (i < s.length && s[i] !== '"') {
          const d = s[i];
          if (d === "\\" && i + 1 < s.length) {
            const e = s[i + 1];
            if (e === "\n") {
              i += 2;
              continue;
            }
            v += '$`"\\'.includes(e) ? e : "\\" + e;
            i += 2;
            continue;
          }
          if (d === "$") {
            dollar();
            continue;
          }
          if (d === "`") {
            const j = s.indexOf("`", i + 1);
            if (j === -1) {
              broken = true;
              subs.push(s.slice(i + 1));
              i = s.length;
            } else {
              subs.push(s.slice(i + 1, j).replace(/\\`/g, "`"));
              i = j + 1;
            }
            v += DYN;
            dyn = true;
            continue;
          }
          v += d;
          i++;
        }
        if (i >= s.length) broken = true;
        i++;
        continue;
      }
      if (c === "$") {
        started = true;
        dollar();
        continue;
      }
      if (c === "`") {
        started = true;
        const j = s.indexOf("`", i + 1);
        if (j === -1) {
          broken = true;
          subs.push(s.slice(i + 1));
          i = s.length;
        } else {
          subs.push(s.slice(i + 1, j).replace(/\\`/g, "`"));
          i = j + 1;
        }
        v += DYN;
        dyn = true;
        continue;
      }
      if (c === "~" && atStart()) {
        const n = s[i + 1];
        if (n === void 0 || n === "/" || isSpace(n) || OP_CHARS.has(n)) {
          v += home;
          i++;
          started = true;
          continue;
        }
      }
      v += c;
      i++;
      started = true;
    }
    if (!started && v === "") return void 0;
    return { v, quoted, dyn: dyn || /[*?]/.test(v), vars };
  };
  const skipSpaces = () => {
    while (i < s.length && (isSpace(s[i]) || s[i] === "\\" && s[i + 1] === "\n")) i += isSpace(s[i]) ? 1 : 2;
  };
  while (i < s.length) {
    skipSpaces();
    if (i >= s.length) break;
    const c = s[i];
    const n = s[i + 1];
    if (c === "#") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      toks.push({ t: "op", v: ";" });
      i++;
      if (pending.length > 0) {
        i = skipHeredocs(s, i, pending);
        pending.length = 0;
      }
      continue;
    }
    if ((c === "<" || c === ">") && n === "(") {
      const j = findClose(s, i + 2);
      if (j === -1) {
        broken = true;
        subs.push(s.slice(i + 2));
        i = s.length;
      } else {
        subs.push(s.slice(i + 2, j - 1));
        i = j;
      }
      toks.push({ t: "w", w: { v: DYN, quoted: false, dyn: true, vars: [] } });
      continue;
    }
    if (c === "&" && n === ">") {
      const op = s[i + 2] === ">" ? "&>>" : "&>";
      i += op.length;
      skipSpaces();
      const target = readWord();
      toks.push({ t: "r", v: op, target });
      continue;
    }
    if (c === "<" || c === ">") {
      let op;
      if (c === "<") {
        if (n === "<" && s[i + 2] === "<") op = "<<<";
        else if (n === "<" && s[i + 2] === "-") op = "<<-";
        else if (n === "<") op = "<<";
        else if (n === "&") op = "<&";
        else if (n === ">") op = "<>";
        else op = "<";
      } else {
        if (n === ">") op = ">>";
        else if (n === "&") op = ">&";
        else if (n === "|") op = ">|";
        else op = ">";
      }
      i += op.length;
      skipSpaces();
      const target = readWord();
      if ((op === "<<" || op === "<<-") && target) {
        pending.push({ delim: target.v.replace(new RegExp(DYN, "g"), ""), strip: op === "<<-", word: observe2 ? target : void 0 });
      }
      toks.push({ t: "r", v: op, target });
      continue;
    }
    if (c === "|") {
      const op = n === "|" ? "||" : n === "&" ? "|&" : "|";
      toks.push({ t: "op", v: op });
      i += op.length;
      continue;
    }
    if (c === "&") {
      const op = n === "&" ? "&&" : "&";
      toks.push({ t: "op", v: op });
      i += op.length;
      continue;
    }
    if (c === ";") {
      const op = n === ";" ? ";;" : n === "&" ? ";&" : ";";
      toks.push({ t: "op", v: op });
      i += op.length;
      continue;
    }
    if (c === "(" || c === ")") {
      toks.push({ t: "op", v: c });
      i++;
      continue;
    }
    const start = i;
    const w = readWord();
    if (w === void 0) {
      i = Math.max(i, start + 1);
      continue;
    }
    if (/^\d+$/.test(w.v) && !w.quoted && (s[i] === "<" || s[i] === ">")) continue;
    toks.push({ t: "w", w });
  }
  return { toks, subs, broken };
}

// ../kite/hooks/bash.ts
function split(toks) {
  const out = [];
  let cur = { words: [], redirs: [] };
  const flush = () => {
    if (cur.words.length > 0 || cur.redirs.length > 0) out.push({ kind: "cmd", cmd: cur });
    cur = { words: [], redirs: [] };
  };
  for (const t of toks) {
    if (t.t === "w") cur.words.push(t.w);
    else if (t.t === "r") cur.redirs.push({ v: t.v, target: t.target });
    else if (t.v === "(") {
      flush();
      out.push({ kind: "open" });
    } else if (t.v === ")") {
      flush();
      out.push({ kind: "close" });
    } else {
      if ((t.v === "|" || t.v === "|&") && cur.words.length > 0) cur.piped = true;
      flush();
    }
  }
  flush();
  return out;
}
function droppedStages(units) {
  const out = new Array(units.length).fill(false);
  for (let k = units.length - 2; k >= 0; k--) {
    const u = units[k];
    const next = units[k + 1];
    if (u.kind !== "cmd" || !u.cmd.piped || next.kind !== "cmd") continue;
    out[k] = isValueDropper(next.cmd.words.map((w) => w.v)) || out[k + 1];
  }
  return out;
}
function isValueDropper(argv) {
  const name = baseName(argv[0] ?? "");
  const args = argv.slice(1);
  if (name === "wc") return true;
  if (name === "cut") {
    const delim = args.some((a, k) => a === "-d=" || a === "--delimiter==" || a === "-d" && args[k + 1] === "=");
    const first = args.some((a, k) => a === "-f1" || a === "--fields=1" || a === "-f" && args[k + 1] === "1");
    return delim && first;
  }
  if (name === "grep" || name === "egrep" || name === "fgrep" || name === "rg") {
    return args.some((a) => a === "--count" || a === "--quiet" || a === "--silent" || a === "--files-with-matches" || /^-[A-Za-z]*[cqlL][A-Za-z]*$/.test(a));
  }
  if (name === "awk") {
    const sep3 = args.some((a, k) => a === "-F=" || a === "-F" && args[k + 1] === "=");
    return sep3 && args.some((a) => /^\{\s*print \$1;?\s*\}$/.test(a.trim()));
  }
  if (name === "sed") return args.some((a) => /^s(.)=\.\*\$?\1\1g?$/.test(a));
  return false;
}
var WHOLE_READERS = /* @__PURE__ */ new Set(["cat", "bat", "batcat", "less", "more", "tac", "nl", "textutil", "pdftotext", "zcat", "gzcat", "plutil", "xmllint", "iconv"]);
var MAX_DEPTH = 6;
function addUnique(list2, v) {
  if (!list2.includes(v)) list2.push(v);
}
function head(state, text2) {
  if (state.out.heads.length < 8 && text2) addUnique(state.out.heads, text2.length > 120 ? text2.slice(0, 117) + "..." : text2);
}
var NAME_WORD = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
var SUB_WORD = /^[a-z][a-z0-9:_-]{0,23}$/;
var ENTRY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
var HOST_TEXT = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9-]{1,63})*)$/;
var SCRIPT_PATH = /^[A-Za-z0-9_./~@+-]{1,200}\.(?:py|js|mjs|cjs|ts|mts|cts|tsx|jsx|sh|bash|zsh|rb|pl|php|swift|lua|r|jl|go|ps1)$/i;
var SCRIPT_RUNNERS = /* @__PURE__ */ new Set(["node", "deno", "bun", "python", "python3", "ruby", "perl", "php", "swift", "lua", "Rscript", "julia", "tsx", "ts-node", "osascript", "pwsh", "sh", "bash", "zsh", "dash", "ksh", "fish"]);
var SUBCOMMAND_TOOLS = /* @__PURE__ */ new Set([
  "git",
  "gh",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "npx",
  "pnpx",
  "bunx",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "cargo",
  "rustup",
  "go",
  "uv",
  "uvx",
  "pip",
  "pip3",
  "pipx",
  "poetry",
  "conda",
  "brew",
  "port",
  "apt",
  "apt-get",
  "make",
  "just",
  "terraform",
  "gradle",
  "mvn",
  "dotnet",
  "swift",
  "xcrun",
  "xcodebuild",
  "aws",
  "gcloud",
  "az",
  "firebase",
  "vercel",
  "netlify",
  "wrangler",
  "supabase",
  "fly",
  "flyctl",
  "heroku",
  "claude",
  "codex",
  "flutter",
  "dart",
  "pod",
  "bundle",
  "rails",
  "rake",
  "mix",
  "zig",
  "nix",
  "systemctl",
  "launchctl",
  "tmux",
  "rclone",
  "gsutil",
  "ollama",
  "pytest",
  "jest",
  "vitest",
  "tsc",
  "eslint",
  "prettier",
  "turbo",
  "nx",
  "lerna",
  "composer",
  "ansible",
  "vagrant",
  "pulumi",
  "gem",
  "cmake",
  "ninja",
  "meson",
  "bazel"
]);
function commandName(v) {
  const name = v.slice(v.lastIndexOf("/") + 1);
  return NAME_WORD.test(name) ? name : "command";
}
function subcommandWord(v) {
  return v !== void 0 && SUB_WORD.test(v) ? v : void 0;
}
function hostText(v) {
  const host = v.trim().toLowerCase();
  return host.length <= 253 && HOST_TEXT.test(host) ? host : void 0;
}
var VERSION_SEGMENT = /^v\d+(?:\.\d+)*(?:[a-z]+\d*)?$/i;
function isTokenLike(seg) {
  if (seg.length >= 16) return true;
  if (/[:@=%~+,;!$&'*]/.test(seg)) return true;
  if (/^\d{10,}$/.test(seg)) return true;
  const hasDigit = /[0-9]/.test(seg);
  const hasLetter = /[A-Za-z]/.test(seg);
  return hasDigit && hasLetter && seg.length >= 4 && !VERSION_SEGMENT.test(seg);
}
function maskPath(path) {
  if (path === "") return "";
  return path.split("/").map((seg) => seg === "" || !isTokenLike(seg) ? seg : "\u2026").join("/");
}
function commandText(name, args, state) {
  const shownName = commandName(name);
  if (shownName === "command") return shownName;
  const first = positionals(args).pos[0];
  if (first === void 0 || first.v.includes(DYN)) return shownName;
  if (SUBCOMMAND_TOOLS.has(shownName)) {
    const sub = subcommandWord(first.v);
    return sub === void 0 ? shownName : `${shownName} ${sub}`;
  }
  if (SCRIPT_RUNNERS.has(shownName) && SCRIPT_PATH.test(first.v)) {
    const abs = resolveWord(first, state);
    if (abs !== void 0) return `${shownName} ${shown(abs, state)}`;
  }
  return shownName;
}
function clean(v) {
  return v.replace(VAR_RE, (_, n) => "$" + n).split(DYN).join("\u2026");
}
function expand(v, state) {
  if (!v.includes(VAR_OPEN)) return v;
  return v.replace(VAR_RE, (_, n) => {
    if (n === "PWD") return state.cwd;
    const known = state.vars.get(n);
    return known === void 0 ? DYN : known;
  });
}
function expandWord(w, state) {
  return w.v.includes(VAR_OPEN) ? { ...w, literal: clean(w.v), v: expand(w.v, state) } : w;
}
var ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/;
function assign(word2, state) {
  const m = ASSIGN.exec(word2);
  if (!m) return;
  const name = m[1];
  let value = m[3];
  if (value === "~" || value.startsWith("~/")) value = state.home + value.slice(1);
  if (m[2] === "+" || value.includes(DYN) || value.includes(VAR_OPEN)) state.vars.delete(name);
  else state.vars.set(name, value);
}
function shown(abs, state) {
  return displayPath(abs, state.home);
}
function isFlag(w) {
  return w.v.startsWith("-") && w.v !== "-" && w.v !== "--" && !w.quoted;
}
function isFlagText(v) {
  return v.startsWith("-") && v !== "-" && v !== "--";
}
function positionals(words2, valueFlags = {}) {
  const pos = [];
  const flags = [];
  let endOfFlags = false;
  for (let i = 0; i < words2.length; i++) {
    const w = words2[i];
    if (endOfFlags) {
      pos.push(w);
      continue;
    }
    if (w.v === "--" && !w.quoted) {
      endOfFlags = true;
      continue;
    }
    if (!isFlag(w)) {
      pos.push(w);
      continue;
    }
    const v = w.v;
    if (v.startsWith("--")) {
      const eq = v.indexOf("=");
      const name = eq === -1 ? v : v.slice(0, eq);
      flags.push(name);
      if (eq === -1) i += valueFlags[name] ?? 0;
      continue;
    }
    if (valueFlags[v] !== void 0) {
      flags.push(v);
      i += valueFlags[v];
      continue;
    }
    if (/^-\d+$/.test(v)) {
      flags.push(v);
      continue;
    }
    for (let k = 1; k < v.length; k++) {
      const f = "-" + v[k];
      flags.push(f);
      const n = valueFlags[f];
      if (n !== void 0 && n > 0) {
        if (k === v.length - 1) i += n;
        break;
      }
    }
  }
  return { pos, flags };
}
function hasFlag(flags, wanted) {
  if (!wanted || wanted.length === 0) return false;
  return flags.some((f) => wanted.includes(f));
}
function flagValues(words2, names3, valueFlags = {}) {
  const out = [];
  for (let i = 0; i < words2.length; i++) {
    const w = words2[i];
    const v = w.v;
    if (w.quoted && !v.startsWith("-")) continue;
    if (v === "--") break;
    if (names3.includes(v)) {
      const next = words2[i + 1];
      if (next) out.push(next.v);
      i++;
      continue;
    }
    if (v.startsWith("--")) {
      for (const n of names3) {
        if (!n.startsWith("--")) continue;
        if (v === n) {
          const next = words2[i + 1];
          if (next) out.push(next.v);
        } else if (v.startsWith(n + "=")) out.push(v.slice(n.length + 1));
      }
      continue;
    }
    if (!v.startsWith("-") || v.length < 2) continue;
    for (let k = 1; k < v.length; k++) {
      const f = "-" + v[k];
      const takes = names3.includes(f) || (valueFlags[f] ?? 0) > 0;
      if (!takes) continue;
      if (names3.includes(f)) {
        if (k < v.length - 1) out.push(v.slice(k + 1));
        else {
          const next = words2[i + 1];
          if (next) out.push(next.v);
        }
      }
      break;
    }
  }
  return out;
}
function resolveWord(w, state) {
  if (w.v.includes(DYN) || w.v === "" || w.v === "-") return void 0;
  if (state.dynamicArgs) return void 0;
  return resolvePath(w.v, state.cwd, state.home);
}
function addRead(state, w, cmdText, kind) {
  const abs = resolveWord(w, state);
  if (abs === void 0) {
    if (w.v !== "-") state.out.unknown = true;
    return;
  }
  if (kind === "list" || state.dropValues) {
    addUnique(state.out.lists, abs);
    return;
  }
  addUnique(state.out.reads, abs);
  if (kind === "search") addUnique(state.out.searches, abs);
  if (kind === "read" && WHOLE_READERS.has(cmdText) && state.piped !== true) addUnique(state.out.wholes, abs);
  const rule2 = secretFileRule(abs, state.home, state.rules) ?? (kind === "search" ? secretDirRule(abs, state.home, state.rules) : void 0);
  if (rule2 && state.out.secretCommand === void 0) {
    state.out.secretCommand = `${cmdText} ${shown(abs, state)}`;
    state.out.secretRuleId = rule2.id;
  }
}
function setSecret(state, text2, id) {
  if (state.dropValues) return;
  if (state.out.secretCommand === void 0) {
    state.out.secretCommand = text2;
    state.out.secretRuleId = id;
  }
}
function setOutbound(state, text2, id) {
  if (state.step) state.step.outboundRule = id;
  if (state.out.outbound === void 0) {
    state.out.outbound = text2;
    state.out.outboundRuleId = id;
  }
}
function setExternal(state, text2, kind, id, hasQuery = false) {
  if (state.out.external === void 0 || kind === "external_text" && state.out.externalKind === "web") {
    state.out.external = text2;
    state.out.externalKind = kind;
    state.out.externalRuleId = id;
    state.out.externalHasQuery = hasQuery;
  }
}
function parseUrl(raw, rules = RULES) {
  let s = raw.trim();
  if (s.includes(DYN)) {
    s = s.split(DYN).join("");
  }
  if (!s) return void 0;
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(s);
  let rest;
  if (m) {
    const scheme = m[1].toLowerCase();
    if (!["http", "https", "ftp", "ftps", "ws", "wss"].includes(scheme)) return void 0;
    rest = m[2];
  } else {
    if (s.startsWith("-") || s.startsWith("/") || s.startsWith(".") || s.startsWith("@")) return void 0;
    if (!/^[A-Za-z0-9.-]+(:\d+)?(\/|$|\?)/.test(s) || !/[A-Za-z0-9-]\.[A-Za-z]{2,}|^localhost/.test(s)) return void 0;
    rest = s;
  }
  const slash = rest.search(/[/?#]/);
  let authority = slash === -1 ? rest : rest.slice(0, slash);
  let tail = slash === -1 ? "" : rest.slice(slash);
  const at = authority.lastIndexOf("@");
  if (at !== -1) authority = authority.slice(at + 1);
  let host = authority.toLowerCase();
  if (!host.startsWith("[")) host = host.replace(/:\d+$/, "");
  else host = host.replace(/\]:\d+$/, "]");
  const q = tail.search(/[?#]/);
  const hasQuery = tail.includes("?") && tail.slice(tail.indexOf("?") + 1).length > 0;
  if (q !== -1) tail = tail.slice(0, q);
  const local = rules.outbound.localHosts.includes(host) || host.endsWith(".localhost") || host.endsWith(".local") || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host);
  return { host, path: tail === "/" ? "" : tail, hasQuery, local };
}
function urlText(u) {
  const host = hostText(u.host) ?? "host";
  const masked = maskPath(u.path);
  const p = masked.length > 60 ? masked.slice(0, 57) + "..." : masked;
  return host + p;
}
var valueOptions = (names3) => Object.fromEntries(names3.map((name) => [name, 1]));
var CURL = valueOptions([
  "-o",
  "-H",
  "-A",
  "-e",
  "-u",
  "-X",
  "-d",
  "-F",
  "-T",
  "-x",
  "-b",
  "-c",
  "-K",
  "-m",
  "-w",
  "-r",
  "-E",
  "-C",
  "-Y",
  "-y",
  "-z",
  "-U",
  "-Q",
  "-t",
  "-P",
  "-D",
  "--output",
  "--header",
  "--user-agent",
  "--referer",
  "--user",
  "--request",
  "--proxy",
  "--cookie",
  "--cookie-jar",
  "--config",
  "--max-time",
  "--write-out",
  "--range",
  "--cert",
  "--key",
  "--cacert",
  "--capath",
  "--url",
  "--connect-timeout",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "--resolve",
  "--interface",
  "--limit-rate",
  "--dns-servers",
  "--unix-socket",
  "--abstract-unix-socket",
  "--oauth2-bearer",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--data-ascii",
  "--json",
  "--form",
  "--form-string",
  "--upload-file",
  "--output-dir",
  "--proxy-user",
  "--connect-to",
  "--aws-sigv4",
  "--variable",
  "--expand-url",
  "--trace",
  "--trace-ascii",
  "--stderr",
  "--dump-header",
  "--request-target",
  "--url-query",
  "--max-filesize",
  "--expand-data",
  "--create-file-mode",
  "--happy-eyeballs-timeout-ms",
  "--keepalive-time",
  "--speed-limit",
  "--speed-time",
  "--time-cond",
  "--max-redirs",
  "--hostpubmd5",
  "--pubkey"
]);
var WGET = valueOptions([
  "-O",
  "-o",
  "-a",
  "-t",
  "-T",
  "-w",
  "-P",
  "-U",
  "-e",
  "-i",
  "-l",
  "-A",
  "-R",
  "-D",
  "-X",
  "-I",
  "-B",
  "--header",
  "--user",
  "--password",
  "--http-user",
  "--http-password",
  "--load-cookies",
  "--save-cookies",
  "--directory-prefix",
  "--output-document",
  "--user-agent",
  "--tries",
  "--timeout",
  "--level",
  "--post-data",
  "--post-file",
  "--method",
  "--body-data",
  "--body-file",
  "--input-file",
  "--output-file",
  "--append-output",
  "--referer",
  "--wait"
]);
var HTTPIE = valueOptions([
  "-a",
  "--auth",
  "-A",
  "--auth-type",
  "-o",
  "--output",
  "--session",
  "--verify",
  "--cert",
  "--cert-key",
  "--proxy",
  "--timeout",
  "-p",
  "--print"
]);
var SSH = valueOptions([
  "-b",
  "-c",
  "-D",
  "-E",
  "-e",
  "-F",
  "-I",
  "-i",
  "-J",
  "-L",
  "-l",
  "-m",
  "-O",
  "-o",
  "-p",
  "-Q",
  "-R",
  "-S",
  "-W",
  "-w",
  "-B",
  "-P"
]);
var SCP = valueOptions([
  "-P",
  "-i",
  "-o",
  "-F",
  "-c",
  "-l",
  "-S",
  "-J",
  "-D",
  "-X"
]);
var RSYNC = valueOptions([
  "-e",
  "--rsh",
  "--exclude",
  "--include",
  "--filter",
  "-f",
  "--exclude-from",
  "--include-from",
  "--files-from",
  "--password-file",
  "--port",
  "--bwlimit",
  "--log-file",
  "--chmod",
  "--chown",
  "-T",
  "--temp-dir",
  "--partial-dir",
  "--backup-dir",
  "--suffix",
  "--compare-dest",
  "--copy-dest",
  "--link-dest",
  "-B",
  "--block-size",
  "--timeout",
  "--contimeout",
  "-M",
  "--remote-option",
  "--info",
  "--debug",
  "--out-format"
]);
function handleCurl(words2, state) {
  const rules = state.rules;
  const valueFlags = CURL;
  const { pos, flags } = positionals(words2, valueFlags);
  const urls = [...pos.map((w) => w.v), ...flagValues(words2, ["--url"])];
  const methods = flagValues(words2, ["-X", "--request"], valueFlags).map((m) => m.toUpperCase());
  const get = hasFlag(flags, ["-G", "--get"]);
  const upload = !get && (hasFlag(flags, rules.outbound.curlUploadFlags) || methods.some((m) => rules.outbound.uploadMethods.includes(m)));
  const files = [];
  for (const v of flagValues(words2, ["-d", "--data", "--data-binary", "--data-urlencode", "--data-ascii", "--json"], valueFlags)) {
    const at = v.indexOf("@");
    if (at === 0 || at > 0 && /^[A-Za-z0-9_.-]*=?@/.test(v.slice(0, at + 1))) files.push(v.slice(at + 1));
  }
  for (const v of flagValues(words2, ["-F", "--form"], valueFlags)) {
    const m = /^[^=]*=[@<]([^;]+)/.exec(v);
    if (m) files.push(m[1]);
  }
  for (const v of flagValues(words2, ["-T", "--upload-file"], valueFlags)) files.push(v);
  for (const v of flagValues(words2, ["-K", "--config"], valueFlags)) {
    const abs = resolvePath(v, state.cwd, state.home);
    if (!v.includes(DYN)) addUnique(state.out.reads, abs);
  }
  const parsed = urls.map((u2) => parseUrl(u2, rules)).filter((u2) => u2 !== void 0);
  if (parsed.length === 0) {
    head(state, "curl");
    state.out.unknown = true;
    return;
  }
  const u = parsed[0];
  head(state, `curl ${urlText(u)}`);
  if (u.local) return;
  if (upload) {
    const method = methods[0] !== void 0 && /^[A-Z]{3,7}$/.test(methods[0]) && methods[0] !== "GET" ? methods[0] : void 0;
    setOutbound(state, `curl ${method ? "-X " + method : "-d"} ${urlText(u)}`, "outbound.curl");
    for (const f of files) {
      if (f === "-" || f.includes(DYN)) continue;
      addUnique(state.out.uploads, resolvePath(f, state.cwd, state.home));
    }
    return;
  }
  setExternal(state, urlText(u), "web", u.hasQuery || get ? "web.curl.query" : "web.curl", u.hasQuery || get);
}
function handleWget(words2, state) {
  const rules = state.rules;
  const { pos, flags } = positionals(words2, WGET);
  const methods = flagValues(words2, ["--method"]).map((m) => m.toUpperCase());
  const upload = hasFlag(flags, rules.outbound.wgetUploadFlags) || methods.some((m) => rules.outbound.uploadMethods.includes(m));
  for (const v of flagValues(words2, ["-i", "--input-file"])) {
    if (!v.includes(DYN) && v !== "-") addUnique(state.out.reads, resolvePath(v, state.cwd, state.home));
  }
  const parsed = pos.map((w) => parseUrl(w.v, rules)).filter((u2) => u2 !== void 0);
  if (parsed.length === 0) {
    head(state, "wget");
    state.out.unknown = true;
    return;
  }
  const u = parsed[0];
  head(state, `wget ${urlText(u)}`);
  if (u.local) return;
  if (upload) {
    setOutbound(state, `wget --post ${urlText(u)}`, "outbound.wget");
    for (const f of flagValues(words2, ["--post-file", "--body-file"])) {
      if (!f.includes(DYN)) addUnique(state.out.uploads, resolvePath(f, state.cwd, state.home));
    }
    return;
  }
  setExternal(state, urlText(u), "web", u.hasQuery ? "web.curl.query" : "web.curl", u.hasQuery);
}
function handleHttpie(name, words2, state) {
  const rules = state.rules;
  const { pos } = positionals(words2, HTTPIE);
  let method;
  let rest = pos;
  if (pos[0] && /^[A-Z]+$/.test(pos[0].v)) {
    method = pos[0].v;
    rest = pos.slice(1);
  }
  const urlWord = rest[0];
  const u = urlWord ? parseUrl(urlWord.v.startsWith(":") ? "localhost" + urlWord.v : urlWord.v, rules) : void 0;
  if (!u) {
    head(state, name);
    state.out.unknown = true;
    return;
  }
  head(state, `${name} ${urlText(u)}`);
  if (u.local) return;
  const items = rest.slice(1).map((w) => w.v);
  const dataItems = items.filter((it) => /^[^=:@]+(:=|=|@|:=@|=@)/.test(it) && !/^[^=]+==/.test(it));
  const sends = method !== void 0 && rules.outbound.uploadMethods.includes(method) || method === void 0 && dataItems.length > 0;
  if (sends) {
    setOutbound(state, `${name} ${method ?? "POST"} ${urlText(u)}`, "outbound.httpie");
    for (const it of dataItems) {
      const m = /^[^=:@]+(?:=@|:=@|@)(.+)$/.exec(it);
      if (m && !m[1].includes(DYN)) addUnique(state.out.uploads, resolvePath(m[1], state.cwd, state.home));
    }
    return;
  }
  setExternal(state, urlText(u), "web", "web.curl", u.hasQuery || items.some((it) => /^[^=]+==/.test(it)));
}
var REMOTE = /^(?:[^@/\s]+@)?(?:\[[^\]]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):(?!\/\/)/;
function isRemoteSpec(v) {
  if (v.startsWith("/") || v.startsWith(".") || v.startsWith("~")) return false;
  return REMOTE.test(v) || v.startsWith("rsync://") || /^[A-Za-z0-9_-]+:/.test(v);
}
function remoteHost(v) {
  if (v.startsWith("rsync://")) return v.slice(8).split("/")[0] ?? v;
  const noUser = v.includes("@") ? v.slice(v.indexOf("@") + 1) : v;
  return noUser.split(":")[0] ?? noUser;
}
function handleRemoteCopy(name, words2, state) {
  const valueFlags = name === "scp" ? SCP : name === "rsync" ? RSYNC : { "--config": 1, "--transfers": 1, "--checkers": 1, "--include": 1, "--exclude": 1, "--filter": 1, "--bwlimit": 1, "--log-file": 1 };
  let { pos } = positionals(words2, valueFlags);
  if (name === "rclone") {
    const verb = pos[0]?.v ?? "";
    if (!["copy", "sync", "move", "copyto", "moveto", "copyurl", "rcat"].includes(verb)) {
      head(state, `rclone ${subcommandWord(verb) ?? ""}`.trim());
      return;
    }
    pos = pos.slice(1);
  }
  head(state, name);
  if (pos.length < 2) {
    state.out.unknown = true;
    return;
  }
  const dest = pos[pos.length - 1];
  if (isRemoteSpec(dest.v)) {
    const host = hostText(clean(remoteHost(dest.v)));
    setOutbound(state, host ? `${name} \u2192 ${host}` : name, name === "rsync" ? "outbound.rsync" : name === "rclone" ? "outbound.cloud" : "outbound.scp");
    for (const src of pos.slice(0, -1)) {
      if (isRemoteSpec(src.v)) continue;
      const abs = resolveWord(src, state);
      if (abs) addUnique(state.out.uploads, abs);
    }
  }
}
function handleRemoteShell(name, words2, state) {
  const { pos, flags } = positionals(words2, SSH);
  if (hasFlag(flags, ["-V", "-G", "-Q"])) {
    head(state, name);
    return;
  }
  const hostWord = pos[0];
  if (!hostWord) {
    head(state, name);
    state.out.unknown = true;
    return;
  }
  const host = hostText(clean(remoteHost(hostWord.v.replace(/^(?:ssh|sftp):\/\//, ""))));
  const text2 = host ? `${name} ${host}` : name;
  head(state, text2);
  setOutbound(state, text2, name === "sftp" ? "outbound.sftp" : "outbound.ssh");
}
function handleRawSocket(name, words2, state) {
  const { pos, flags } = positionals(words2, { "-p": 1, "-s": 1, "-w": 1, "-x": 1, "-X": 1, "-e": 1, "-c": 1, "-i": 1, "-q": 1 });
  head(state, name);
  if (name !== "socat" && hasFlag(flags, ["-l", "-z", "--listen"])) return;
  if (pos.length === 0) {
    state.out.unknown = true;
    return;
  }
  const host = pos[0]?.v ?? "";
  if (state.rules.outbound.localHosts.includes(host) || /^127\./.test(host)) return;
  const shownHost = hostText(clean(host));
  setOutbound(state, shownHost ? `${name} ${shownHost}` : name, "outbound.nc");
}
function handleGh(words2, state) {
  const rules = state.rules;
  const { pos, flags } = positionals(words2, {
    "-R": 1,
    "--repo": 1,
    "--hostname": 1,
    "-X": 1,
    "--method": 1,
    "-f": 1,
    "-F": 1,
    "--field": 1,
    "--raw-field": 1,
    "-H": 1,
    "--header": 1,
    "--input": 1,
    "-q": 1,
    "--jq": 1,
    "-t": 1,
    "--template": 1,
    "--json": 1,
    "-b": 1,
    "--body": 1,
    "-T": 1,
    "--title": 1,
    "-B": 1,
    "--base": 1,
    "--head": 1,
    "-l": 1,
    "--label": 1,
    "-a": 1,
    "--assignee": 1,
    "-m": 1,
    "--milestone": 1,
    "--body-file": 1,
    "-L": 1,
    "--limit": 1,
    "-s": 1,
    "--state": 1,
    "-A": 1,
    "--author": 1,
    "-S": 1,
    "--search": 1,
    "--cache": 1,
    "-p": 1,
    "--project": 1,
    "-r": 1,
    "--reviewer": 1,
    "-e": 1,
    "--editor": 0
  });
  const noun = pos[0]?.v ?? "";
  const verb = pos[1]?.v ?? "";
  const arg = pos[2]?.v;
  if (noun === "api") {
    const endpoint2 = verb;
    const methods = flagValues(words2, ["-X", "--method"]).map((m) => m.toUpperCase());
    const hasFields = hasFlag(flags, rules.outbound.ghApiFieldFlags);
    let method = methods[0] ?? (hasFields ? "POST" : "GET");
    if (endpoint2 === "graphql") {
      const q = [...flagValues(words2, ["-f", "--raw-field", "-F", "--field"])].join(" ");
      method = /\bmutation\b/.test(q) ? "POST" : "GET";
      head(state, "gh api graphql");
      if (method === "POST") setOutbound(state, "gh api graphql mutation", "outbound.gh_api");
      else if (/\b(issues?|pullRequests?|comments?|reviews?|discussions?)\b/.test(q)) setExternal(state, "gh api graphql", "external_text", "external.gh_api");
      return;
    }
    const shownEp = maskPath(clean(endpoint2).replace(/\?.*$/, ""));
    head(state, `gh api ${shownEp}`);
    if (rules.outbound.uploadMethods.includes(method) || method === "DELETE") {
      setOutbound(state, `gh api -X ${/^[A-Z]{3,7}$/.test(method) ? method : "POST"} ${shownEp}`, "outbound.gh_api");
      return;
    }
    let re;
    try {
      re = new RegExp(rules.external.ghApiPattern);
    } catch {
      re = /(^|\/)(issues|pulls|comments)(\/|$)/;
    }
    if (re.test(endpoint2)) setExternal(state, `gh api ${shownEp}`, "external_text", "external.gh_api");
    return;
  }
  const text2 = ["gh", subcommandWord(noun), subcommandWord(verb), ghArgText(arg)].filter(Boolean).join(" ");
  head(state, text2);
  if (noun === "issue" && verb === "view") {
    setExternal(state, text2, "external_text", "external.gh_issue");
    return;
  }
  if (noun === "pr" && verb === "view") {
    const json = flagValues(words2, ["--json"]).join(",");
    if (hasFlag(flags, ["-c", "--comments"]) || /comments|reviews/.test(json)) {
      setExternal(state, text2, "external_text", "external.gh_pr_comments");
    }
    return;
  }
  if (noun === "auth" || noun === "search" || noun === "browse" || noun === "status" || noun === "completion") return;
  if (rules.outbound.ghVerbs.includes(verb)) {
    setOutbound(state, text2, "outbound.gh");
    return;
  }
}
function ghArgText(arg) {
  if (arg === void 0 || isFlagText(arg) || arg.includes(DYN)) return void 0;
  if (/^#?\d{1,10}$/.test(arg)) return arg;
  return /^[A-Za-z0-9_.\/-]{1,60}$/.test(arg) && maskPath(arg) === arg ? arg : void 0;
}
function handleGit(words2, state) {
  const rules = state.rules;
  let cwd = state.cwd;
  let i = 0;
  while (i < words2.length) {
    const v = words2[i].v;
    if (v === "-C") {
      const dir = words2[i + 1];
      if (dir) {
        if (dir.v.includes(DYN)) state.out.unknown = true;
        else cwd = resolvePath(dir.v, cwd, state.home);
      }
      i += 2;
      continue;
    }
    if (v === "-c" || v === "--git-dir" || v === "--work-tree" || v === "--namespace" || v === "--exec-path" || v === "--config-env") {
      i += 2;
      continue;
    }
    if (v.startsWith("-")) {
      if (v.startsWith("--work-tree=")) cwd = resolvePath(v.slice(12), cwd, state.home);
      i++;
      continue;
    }
    break;
  }
  const sub = words2[i]?.v ?? "";
  const rest = words2.slice(i + 1);
  const local = { ...state, cwd };
  const where = cwd === state.cwd ? "" : ` -C ${shown(cwd, state)}`;
  const text2 = `git${where} ${subcommandWord(sub) ?? ""}`.trim();
  head(state, text2);
  const out = rules.outbound.commands.find((c) => c.argv[0] === "git" && c.argv[1] === sub);
  if (out) {
    if (sub === "push" && rest.some((w) => w.v === "--dry-run" || w.v === "-n")) return;
    setOutbound(state, `git${where} ${sub}`, out.id);
    return;
  }
  if (sub === "credential" && rest[0]?.v === "fill") {
    setSecret(state, "git credential fill", "secret.command.git_credential");
    return;
  }
  if (sub === "stash" && rest[0]?.v !== "show") {
    addUnique(state.out.lists, cwd);
    return;
  }
  if (rules.gitReadSubcommands.includes(sub)) {
    addUnique(state.out.reads, cwd);
    const pathKind = gitNamesOnly(sub, rest.map((w) => w.v)) ? "list" : "read";
    let afterDashes = false;
    const { pos } = positionals(rest, { "-n": 1, "--max-count": 1, "-L": 1, "-S": 1, "-G": 1, "--author": 1, "--grep": 1, "--since": 1, "--until": 1, "-U": 1, "--format": 1, "--pretty": 1, "-e": 1, "-f": 1 });
    for (const w of rest) {
      if (w.v === "--" && !w.quoted) afterDashes = true;
      else if (afterDashes) addRead(local, w, text2, pathKind);
    }
    for (const w of pos) {
      const v = w.v;
      if (v.includes(DYN)) continue;
      const colon = v.indexOf(":");
      if (colon > 0 && !v.includes("://")) {
        const p = v.slice(colon + 1);
        if (p) addRead(local, { ...w, v: p }, text2, sub === "show" || sub === "cat-file" ? "read" : pathKind);
        continue;
      }
      if (sub === "grep" && w === pos[0]) continue;
      if (v.includes("..") || /^[0-9a-f]{7,40}$/.test(v) || /^(HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)([~^]\d*)*$/.test(v)) continue;
      if (v.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(v) || v.startsWith(".")) {
        if (/^v?\d+(\.\d+)+$/.test(v)) continue;
        if (/^(origin|upstream)\//.test(v)) continue;
        addRead(local, w, text2, pathKind);
      }
    }
    return;
  }
  if (rules.gitListSubcommands.includes(sub)) {
    addUnique(state.out.lists, cwd);
    return;
  }
}
var GIT_PATCH_FLAGS = /^(-p|-u|--patch|-U\d*|--unified(=\d+)?|--cc|-c|--word-diff(=.*)?|--color-words(=.*)?|-L.*|--patch-with-stat|--patch-with-raw)$/;
var GIT_SUMMARY_FLAGS = /^(--stat(=.*)?|--numstat|--shortstat|--name-only|--name-status|--summary|--dirstat(=.*)?|-X|--compact-summary|--raw|--quiet|--exit-code|-s|--no-patch)$/;
function gitNamesOnly(sub, args) {
  const patch = args.some((a) => GIT_PATCH_FLAGS.test(a));
  if (sub === "log" || sub === "whatchanged" || sub === "shortlog") return !patch;
  if (sub === "diff" || sub === "show" || sub === "format-patch" || sub === "range-diff") return !patch && args.some((a) => GIT_SUMMARY_FLAGS.test(a));
  if (sub === "grep") return args.some((a) => /^(--count|--name-only|--files-with-matches|--files-without-match|--quiet|-[A-Za-z]*[clLq][A-Za-z]*)$/.test(a));
  if (sub === "cat-file") return args.some((a) => a === "-t" || a === "-s" || a === "-e");
  return false;
}
function matchesArgv(pos, argv, skip = 0) {
  for (let k = skip; k < argv.length; k++) {
    if (pos[k - skip]?.v !== argv[k]) return false;
  }
  return true;
}
function checkSecretCommands(name, words2, state) {
  for (const rule2 of state.rules.secretCommands) {
    if (rule2.argv[0] !== name) continue;
    const { pos, flags } = positionals(words2);
    if (!matchesArgv(pos, rule2.argv, 1)) continue;
    const after = pos.slice(rule2.argv.length - 1).filter((w) => name !== "env" || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.v));
    if (rule2.anyFlag && !rule2.anyFlag.some((f) => flags.includes(f) || words2.some((w) => w.v === f || w.v.startsWith(f + "=")))) continue;
    const mode = rule2.args ?? "any";
    const nextIsSecretName = after[0] !== void 0 && isSecretName(after[0].v, state.rules);
    if (mode === "bare" && words2.length > rule2.argv.length - 1) continue;
    if (mode === "none" && after.length > 0) continue;
    if (mode === "secret_name" && !nextIsSecretName) continue;
    if (mode === "none_or_secret_name" && after.length > 0 && !nextIsSecretName) continue;
    const entry = after[0] && mode !== "none" && ENTRY_NAME.test(after[0].v) ? after[0].v : void 0;
    const text2 = [...rule2.argv, ...entry ? [entry] : []].join(" ");
    head(state, text2);
    setSecret(state, text2, rule2.id);
    return true;
  }
  return false;
}
function handleFind(words2, state) {
  let i = 0;
  const roots = [];
  while (i < words2.length && ["-H", "-L", "-P", "-E", "-X", "-d", "-s", "-x"].includes(words2[i].v)) i++;
  while (i < words2.length && words2[i].v === "-f") {
    const w = words2[i + 1];
    if (w) roots.push(w);
    i += 2;
  }
  while (i < words2.length) {
    const v = words2[i].v;
    if (v.startsWith("-") || v === "(" || v === "!" || v === "\\(") break;
    roots.push(words2[i]);
    i++;
  }
  const expr = words2.slice(i);
  const names3 = [];
  let execCmd;
  for (let k = 0; k < expr.length; k++) {
    const v = expr[k].v;
    if ((v === "-name" || v === "-iname" || v === "-path" || v === "-ipath") && expr[k + 1]) names3.push(expr[k + 1].v);
    if ((v === "-exec" || v === "-execdir" || v === "-ok" || v === "-okdir") && expr[k + 1]) execCmd ??= expr[k + 1].v;
  }
  const readsContent = execCmd !== void 0 && state.rules.readCommands[baseName(execCmd)]?.kind !== "list" && state.rules.readCommands[baseName(execCmd)] !== void 0;
  if (execCmd !== void 0 && !readsContent && !state.rules.neutralCommands.includes(baseName(execCmd))) state.out.unknown = true;
  const targets = roots.length > 0 ? roots : [{ v: ".", quoted: false, dyn: false, vars: [] }];
  head(state, `find ${targets.map((w) => resolveWord(w, state) ? shown(resolveWord(w, state), state) : "\u2026").join(" ")}`);
  for (const w of targets) {
    const abs = resolveWord(w, state);
    if (!abs) {
      state.out.unknown = true;
      continue;
    }
    if (!readsContent) {
      addUnique(state.out.lists, abs);
    } else {
      addRead(state, { v: abs, quoted: false, dyn: false, vars: [] }, `find -exec ${commandName(execCmd ?? "")}`, "search");
      for (const n of names3) {
        const rule2 = secretFileRule(abs + "/" + (n.split("/").pop() ?? n), state.home, state.rules);
        if (rule2) {
          setSecret(state, `find ${shown(abs, state)} -exec ${commandName(execCmd ?? "")}`, rule2.id);
          break;
        }
      }
    }
  }
}
function baseName(p) {
  return p.slice(p.lastIndexOf("/") + 1);
}
function handleRead(name, spec, words2, state) {
  const { pos, flags } = positionals(words2, spec.valueFlags ?? {});
  if (hasFlag(flags, spec.writeFlags)) {
    head(state, `${name} -i`);
    return;
  }
  let paths = pos;
  const scriptByFlag = hasFlag(flags, spec.scriptFlags);
  const noScript = hasFlag(flags, spec.noScriptFlags);
  if (spec.scriptFirst && !scriptByFlag && !noScript) paths = pos.slice(1);
  if (name === "yq" && paths[0] && ["eval", "e", "eval-all", "ea"].includes(paths[0].v)) paths = paths.slice(2);
  if (name === "sqlite3" || name === "pdftotext") paths = pos.slice(0, 1);
  let kind = spec.kind;
  if (hasFlag(flags, spec.listFlags)) kind = "list";
  const isNameSearch = spec.kind === "search" && kind === "list" && flags.some((f) => NAME_LIST_FLAGS.includes(f) && (spec.listFlags ?? []).includes(f));
  if (paths.length === 0) {
    const cwdDefault = spec.defaultCwd || hasFlag(flags, spec.defaultCwdFlags);
    if (cwdDefault) {
      head(state, `${name} ${shown(state.cwd, state)}`);
      addRead(state, { v: state.cwd, quoted: false, dyn: false, vars: [] }, name, kind === "list" ? "list" : spec.kind === "search" ? "search" : "read");
      if (isNameSearch && state.toFile !== true) state.out.nameSearches.push(name);
    } else {
      head(state, name);
    }
    return;
  }
  const first = paths[0];
  const firstAbs = resolveWord(first, state);
  head(state, firstAbs ? `${name} ${shown(firstAbs, state)}` : name);
  for (const w of paths) addRead(state, w, name, kind === "list" ? "list" : spec.kind === "search" ? "search" : "read");
  if (isNameSearch && state.toFile !== true) state.out.nameSearches.push(name);
}
function stripAssignments(words2) {
  let k = 0;
  while (k < words2.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words2[k].v) && !words2[k].v.startsWith("=")) k++;
  return words2.slice(k);
}
function parseInto(command, state) {
  if (state.depth > MAX_DEPTH) {
    state.out.unknown = true;
    return;
  }
  const lexed = lex(command, state.home, !!state.visit);
  if (lexed.broken) state.out.unknown = true;
  const units = split(lexed.toks);
  const dropped = droppedStages(units);
  const stack = [];
  let pipedInput = [];
  for (let at = 0; at < units.length; at++) {
    const u = units[at];
    if (u.kind === "open") {
      stack.push(state.cwd);
      continue;
    }
    if (u.kind === "close") {
      const back = stack.pop();
      if (back !== void 0) state.cwd = back;
      continue;
    }
    const isDropped = dropped[at] === true;
    if (isDropped) state.dropValues = true;
    const wasPiped = state.piped;
    if (u.cmd.piped === true) state.piped = true;
    try {
      if (state.visit) {
        const direct = u.cmd.redirs.flatMap((r) => r.target?.heredoc !== void 0 ? [r.target.heredoc] : r.v === "<<<" && r.target ? [clean(r.target.v)] : []);
        state.stdin = direct.length ? direct : pipedInput;
        const head2 = baseName(u.cmd.words[0]?.v ?? "");
        const intoPipe = u.cmd.piped && !u.cmd.redirs.some((r) => STDOUT_REDIRECTS.has(r.v));
        pipedInput = intoPipe && ["echo", "printf"].includes(head2) ? [u.cmd.words.slice(1).map((w) => clean(w.v)).join(" ")] : intoPipe && head2 === "cat" && u.cmd.words.length === 1 ? state.stdin : [];
      }
      runSimple(u.cmd, state);
    } finally {
      if (isDropped) state.dropValues = false;
      state.piped = wasPiped;
    }
  }
  for (const sub of lexed.subs) {
    const inner = { ...state, depth: state.depth + 1, dynamicArgs: false, piped: true };
    parseInto(sub, inner);
  }
}
var KEYWORDS_SKIP = /* @__PURE__ */ new Set(["then", "else", "do", "!", "time", "if", "elif", "while", "until", "{", "}", "fi", "done", "esac", "coproc"]);
function runSimple(cmd, state) {
  for (const r of cmd.redirs) {
    if ((r.v === "<" || r.v === "<>") && r.target) {
      const abs = resolveWord(expandWord(r.target, state), state);
      if (abs && state.dropValues) addUnique(state.out.lists, abs);
      else if (abs) {
        addUnique(state.out.reads, abs);
        const rule2 = secretFileRule(abs, state.home, state.rules);
        if (rule2) setSecret(state, `< ${shown(abs, state)}`, rule2.id);
      } else state.out.unknown = true;
    }
  }
  const words2 = cmd.words.map((w) => expandWord(w, state));
  const rest = stripAssignments(words2);
  if (rest.length === 0) {
    for (const w of words2) assign(w.v, state);
    return;
  }
  noteWrites(cmd, rest, state);
  const wasToFile = state.toFile;
  state.toFile = cmd.redirs.some((r) => STDOUT_REDIRECTS.has(r.v) && r.target !== void 0 && !r.target.v.startsWith("/dev/"));
  try {
    const inline = state.visit && words2.slice(0, words2.length - rest.length).findLast((w) => w.v.startsWith("GH_HOST="));
    runWords(rest, inline ? { ...state, ghHost: inline.v.slice(8) } : state);
  } finally {
    state.toFile = wasToFile;
  }
}
var STDOUT_REDIRECTS = /* @__PURE__ */ new Set([">", ">>", ">|", "&>", "&>>"]);
var PRINTERS = /* @__PURE__ */ new Set(["pwd", "date", "whoami", "hostname", "uname", "basename", "dirname", "seq", "jot", "cal", "id", "groups", "uptime", "sw_vers", "arch", "nproc", "which", "whereis", "type", "expr"]);
function printed(state, name) {
  if (state.toFile !== true) state.out.printers.push(name);
}
var NAME_LIST_FLAGS = ["-l", "-L", "--files-with-matches", "--files-without-match", "--files"];
var WRITE_WRAPPERS = { sudo: ["-u", "-g", "-C"], doas: ["-u", "-C"], nohup: [], time: [], command: [], exec: [], nice: ["-n"], caffeinate: [], env: ["-u", "-C"] };
var LAST_WORD_WRITERS = /* @__PURE__ */ new Set(["cp", "mv", "rsync", "ln", "install", "ditto", "ffmpeg", "magick", "convert", "rclone"]);
var OUTPUT_FLAGS = /* @__PURE__ */ new Set(["--output", "--outdir", "--out-dir", "--output-dir", "--out", "--output-document", "--output-file", "--destination", "--dest"]);
var SHORT_OUTPUT = { curl: ["-o"], wget: ["-O"], pandoc: ["-o"], sort: ["-o"], sips: ["-o"], "yt-dlp": ["-o"], gcc: ["-o"], clang: ["-o"], cc: ["-o"], go: ["-o"], unzip: ["-d"], tar: ["-C"] };
function noteWrites(cmd, input, state) {
  const add = (list2, w) => {
    if (w === void 0) return;
    const abs = resolveWord(w, state);
    if (abs !== void 0 && !abs.startsWith("/dev/")) addUnique(list2, abs);
  };
  for (const r of cmd.redirs) if (STDOUT_REDIRECTS.has(r.v) && r.target) add(state.out.writes, expandWord(r.target, state));
  let words2 = input;
  for (let guard = 0; guard < 8; guard++) {
    const name2 = baseName(words2[0]?.v ?? "");
    const takes = WRITE_WRAPPERS[name2];
    if (takes === void 0) break;
    let k = 1;
    while (k < words2.length && (isFlag(words2[k]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words2[k].v))) k += takes.includes(words2[k].v) ? 2 : 1;
    words2 = words2.slice(k);
  }
  const name = baseName(words2[0]?.v ?? "");
  if (name === "") return;
  const args = words2.slice(1);
  const pos = args.filter((w) => !isFlag(w));
  if (name === "mkdir") for (const w of pos) add(state.out.madeDirs, w);
  if (name === "touch" || name === "tee") for (const w of pos) add(state.out.writes, w);
  if (LAST_WORD_WRITERS.has(name) && pos.length >= (name === "ffmpeg" ? 1 : 2)) add(state.out.writes, pos[pos.length - 1]);
  const shorts = SHORT_OUTPUT[name] ?? [];
  args.forEach((w, k) => {
    const v = w.v;
    const eq = v.indexOf("=");
    const flag2 = v.startsWith("--") && eq > 0 ? v.slice(0, eq) : v;
    if (!OUTPUT_FLAGS.has(flag2) && !shorts.includes(flag2)) return;
    if (v.startsWith("--") && eq > 0) add(state.out.writes, { ...w, v: v.slice(eq + 1) });
    else add(state.out.writes, args[k + 1]);
  });
}
function runWords(input, state) {
  let words2 = input;
  const rules = state.rules;
  for (let guard = 0; guard < 32; guard++) {
    words2 = stripAssignments(words2);
    const first = words2[0];
    if (!first) return;
    if (first.v.includes(DYN)) {
      state.out.unknown = true;
      head(state, "command");
      return;
    }
    const name = baseName(first.v);
    const args = words2.slice(1);
    if (KEYWORDS_SKIP.has(first.v)) {
      words2 = args;
      continue;
    }
    if (first.v === "for" || first.v === "case" || first.v === "select" || first.v === "function" || /\(\)$/.test(first.v)) {
      state.out.unknown = true;
      head(state, commandName(first.v));
      return;
    }
    if (first.v === "[[" || first.v === "[" || first.v === "test") return;
    if (name === "sudo" || name === "doas") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) {
        const f = args[k].v;
        k += ["-u", "-g", "-h", "-p", "-C", "-T", "-r", "-t", "-D", "-U"].includes(f) ? 2 : 1;
      }
      words2 = args.slice(k);
      continue;
    }
    if (name === "env") {
      let k = 0;
      let chdir;
      while (k < args.length) {
        const w = args[k];
        if (w.v === "-u" || w.v === "-P") {
          k += 2;
          continue;
        }
        if (w.v === "-C") {
          chdir = args[k + 1]?.v;
          k += 2;
          continue;
        }
        if (w.v === "-S" || w.v === "--split-string") {
          const str3 = args[k + 1]?.v ?? "";
          const inner = { ...state, depth: state.depth + 1 };
          parseInto(str3 + " " + args.slice(k + 2).map((a) => shellQuote(a.v)).join(" "), inner);
          return;
        }
        if (isFlag(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.v)) {
          k++;
          continue;
        }
        break;
      }
      if (k >= args.length) {
        if (!checkSecretCommands("env", [], state)) head(state, "env");
        return;
      }
      if (chdir && !chdir.includes(DYN)) state.cwd = resolvePath(chdir, state.cwd, state.home);
      if (state.visit) {
        const host = args.slice(0, k).findLast((w) => w.v.startsWith("GH_HOST="));
        if (host) state = { ...state, ghHost: host.v.slice(8) };
      }
      words2 = args.slice(k);
      continue;
    }
    if (name === "nohup" || name === "unbuffer" || name === "chronic" || name === "exec" || name === "builtin") {
      words2 = args.filter((w, k) => !(k === 0 && isFlag(w)));
      continue;
    }
    if (name === "time" || name === "caffeinate") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k++;
      words2 = args.slice(k);
      continue;
    }
    if (name === "command") {
      if (args[0] && (args[0].v === "-v" || args[0].v === "-V")) return;
      words2 = args[0]?.v === "-p" ? args.slice(1) : args;
      continue;
    }
    if (name === "nice" || name === "ionice") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-n", "-c", "-p"].includes(args[k].v) ? 2 : 1;
      words2 = args.slice(k);
      continue;
    }
    if (name === "timeout" || name === "gtimeout") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-s", "-k", "--signal", "--kill-after"].includes(args[k].v) ? 2 : 1;
      words2 = args.slice(k + 1);
      continue;
    }
    if (name === "stdbuf") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += /^-[ioe]$/.test(args[k].v) ? 2 : 1;
      words2 = args.slice(k);
      continue;
    }
    if (name === "watch") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-n", "-d", "--interval"].includes(args[k].v) ? 2 : 1;
      words2 = args.slice(k);
      continue;
    }
    if (name === "xargs") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-J", "-R", "-S"].includes(args[k].v) ? 2 : 1;
      state.out.unknown = true;
      words2 = args.slice(k);
      state = { ...state, dynamicArgs: true };
      if (words2.length === 0) return;
      continue;
    }
    if (rules.shells.includes(name)) {
      const k = args.findIndex((w) => isFlag(w) && !w.v.startsWith("--") && w.v.includes("c"));
      if (k !== -1 && args[k + 1]) {
        const inner = { ...state, depth: state.depth + 1 };
        parseInto(args[k + 1].v, inner);
        return;
      }
      head(state, commandText(name, args, state));
      state.out.unknown = true;
      return;
    }
    if (name === "eval") {
      const inner = { ...state, depth: state.depth + 1 };
      parseInto(args.map((a) => a.v).join(" "), inner);
      if (args.some((a) => a.v.includes(DYN))) state.out.unknown = true;
      return;
    }
    if (name === "cd" || name === "pushd") {
      const target = args.find((w) => !isFlag(w));
      if (!target) state.cwd = state.home;
      else if (target.v === "-" || target.v.includes(DYN)) state.out.unknown = true;
      else state.cwd = resolvePath(target.v, state.cwd, state.home);
      return;
    }
    if (name === "popd") {
      state.out.unknown = true;
      return;
    }
    if (state.visit) {
      const step = { cwd: state.cwd, name, args, stdin: state.stdin ?? [], ghHost: state.ghHost ?? state.vars.get("GH_HOST") };
      state.visit(step);
      state = { ...state, step };
    }
    if (checkSecretCommands(name, args, state)) return;
    if (name === "export" || name === "local" || name === "readonly" || name === "declare" || name === "typeset") {
      for (const a of args) if (!isFlag(a)) assign(a.v, state);
      head(state, name);
      return;
    }
    if (name === "echo" || name === "printf" || name === "print") {
      printed(state, name);
      const v = args.flatMap((w) => w.vars).find((n) => /^[A-Z][A-Z0-9_]*$/.test(n) && isSecretName(n, rules));
      if (v) {
        head(state, `${name} $${v}`);
        setSecret(state, `${name} $${v}`, "secret.command.echo_var");
      }
      return;
    }
    const pos = positionals(args).pos.map((w) => w.v);
    const outCmd = name === "git" ? void 0 : rules.outbound.commands.find((c) => c.argv[0] === name && c.argv.slice(1).every((a, k) => pos[k] === a));
    if (outCmd) {
      const text2 = outCmd.argv.join(" ");
      head(state, text2);
      setOutbound(state, text2, outCmd.id);
      return;
    }
    const cloud = rules.outbound.cloudCopy.find((c) => c.argv[0] === name && c.argv.slice(1).every((a, k) => pos[k] === a));
    if (cloud) {
      const rest = pos.slice(cloud.argv.length - 1);
      const dest = rest[rest.length - 1] ?? "";
      head(state, cloud.argv.join(" "));
      if (dest.startsWith(cloud.scheme)) {
        const bucket = hostText(clean(dest.slice(cloud.scheme.length).split("/")[0] ?? ""));
        setOutbound(state, bucket ? `${cloud.argv.join(" ")} \u2192 ${cloud.scheme}${bucket}` : cloud.argv.join(" "), cloud.id);
        for (const src of rest.slice(0, -1)) {
          if (!src.includes("://") && !src.includes(DYN)) addUnique(state.out.uploads, resolvePath(src, state.cwd, state.home));
        }
      }
      return;
    }
    if (name === "git") return handleGit(args, state);
    if (name === "gh") return handleGh(args, state);
    if (name === "curl") return handleCurl(args, state);
    if (name === "wget") return handleWget(args, state);
    if (name === "http" || name === "https" || name === "xh" || name === "xhs") return handleHttpie(name, args, state);
    if (rules.outbound.remoteCopy.includes(name)) return handleRemoteCopy(name, args, state);
    if (rules.outbound.remoteShell.includes(name)) return handleRemoteShell(name, args, state);
    if (rules.outbound.rawSocket.includes(name)) return handleRawSocket(name, args, state);
    if (rules.outbound.mail.includes(name)) {
      const to = positionals(args, { "-s": 1, "-c": 1, "-b": 1, "-r": 1, "-f": 1, "-a": 1, "-S": 1, "-F": 1 }).pos[0]?.v;
      const domain = to !== void 0 && to.includes("@") ? hostText(to.slice(to.lastIndexOf("@") + 1)) : void 0;
      const text2 = domain ? `${commandName(name)} \u2192 ${domain}` : commandName(name);
      head(state, text2);
      setOutbound(state, text2, "outbound.mail");
      for (const a of flagValues(args, ["-a", "-A", "--attach"])) {
        if (!a.includes(DYN)) addUnique(state.out.uploads, resolvePath(a, state.cwd, state.home));
      }
      return;
    }
    if (name === "find" || name === "gfind" || name === "fd" || name === "fdfind") {
      if (name === "fd" || name === "fdfind") {
        const { pos: p } = positionals(args, { "-e": 1, "-t": 1, "-d": 1, "-E": 1, "-x": 1, "-X": 1, "--exec": 1, "--max-depth": 1, "--type": 1, "--extension": 1, "--exclude": 1 });
        const dir = p[1] ?? { v: ".", quoted: false, dyn: false, vars: [] };
        const abs = resolveWord(dir, state);
        head(state, abs ? `${name} ${shown(abs, state)}` : name);
        if (abs) addUnique(state.out.lists, abs);
        else state.out.unknown = true;
        return;
      }
      return handleFind(args, state);
    }
    if (name === "defaults" && args[0]?.v === "read") {
      const domain = args[1]?.v;
      const abs = domain === void 0 ? resolvePath("~/Library/Preferences", state.cwd, state.home) : domain.includes("/") ? resolvePath(domain.endsWith(".plist") ? domain : domain + ".plist", state.cwd, state.home) : resolvePath(`~/Library/Preferences/${domain}.plist`, state.cwd, state.home);
      head(state, `defaults read ${domain !== void 0 && /^[A-Za-z0-9._-]{1,80}$/.test(domain) ? domain : ""}`.trim());
      if (!abs.includes(DYN)) addUnique(state.out.reads, abs);
      return;
    }
    if (name === "unzip") {
      const { pos: pos2, flags } = positionals(args, { "-d": 1, "-x": 1, "-P": 1 });
      const archive = pos2[0];
      const listing = hasFlag(flags, ["-l", "-v", "-Z"]);
      const toStdout = hasFlag(flags, ["-p", "-c"]);
      const archiveAbs = archive ? resolveWord(archive, state) : void 0;
      head(state, archiveAbs ? `unzip ${shown(archiveAbs, state)}` : "unzip");
      if (archive && (listing || toStdout)) addRead(state, archive, name, toStdout ? "read" : "list");
      return;
    }
    if (name === "tar" || name === "bsdtar" || name === "gtar") {
      let mode = "";
      let archive;
      for (let k = 0; k < args.length; k++) {
        const w = args[k];
        const v = w.v;
        if (v.startsWith("--file=")) archive = { ...w, v: v.slice(7) };
        else if (v === "--file" || v === "-f") archive = args[k + 1];
        else if (v === "--list") mode += "t";
        else if (v === "--to-stdout") mode += "O";
        else if (k === 0 && /^[A-Za-z]+$/.test(v) || /^-[A-Za-z]+$/.test(v)) {
          const letters = v.replace(/^-/, "");
          mode += letters;
          if (letters.includes("f") && archive === void 0) {
            const rest = letters.slice(letters.indexOf("f") + 1);
            archive = rest.length > 0 ? { ...w, v: rest } : args[k + 1];
          }
        }
      }
      const archiveAbs = archive ? resolveWord(archive, state) : void 0;
      head(state, archiveAbs ? `${name} ${shown(archiveAbs, state)}` : name);
      const toStdout = mode.includes("O");
      if (archive && (mode.includes("t") || toStdout)) addRead(state, archive, name, toStdout ? "read" : "list");
      return;
    }
    if (name === "pbpaste") {
      head(state, "pbpaste");
      state.out.unknown = true;
      return;
    }
    if (name === "mdfind") {
      const dir = flagValues(args, ["-onlyin"])[0];
      head(state, "mdfind");
      if (dir && !dir.includes(DYN)) addUnique(state.out.lists, resolvePath(dir, state.cwd, state.home));
      else state.out.unknown = true;
      return;
    }
    const spec = rules.readCommands[name];
    if (spec) return handleRead(name, spec, args, state);
    if (name === "open" || name === "code" || name === "cursor") {
      head(state, name);
      return;
    }
    if (rules.neutralCommands.includes(name)) {
      head(state, commandText(name, args, state));
      if (PRINTERS.has(name)) printed(state, name);
      if (["npm", "pnpm", "yarn", "bun", "deno", "node", "npx", "python", "python3", "ruby", "perl", "php", "go", "cargo", "make", "docker", "kubectl", "osascript", "java", "swift", "uv", "pip", "pip3", "claude", "codex", "terraform", "gradle", "mvn", "dotnet", "pytest", "jest", "vitest", "xcodebuild", "xcrun"].includes(name)) {
        state.out.unknown = true;
      }
      return;
    }
    head(state, commandText(name, args, state));
    state.out.unknown = true;
    return;
  }
  state.out.unknown = true;
}
function shellQuote(v) {
  return "'" + v.replace(/'/g, "'\\''") + "'";
}
function parseCommand(command, cwd, home, rules = RULES, visit) {
  const out = { reads: [], lists: [], searches: [], wholes: [], writes: [], madeDirs: [], uploads: [], heads: [], printers: [], nameSearches: [], unknown: false };
  try {
    if (typeof command !== "string" || command.trim() === "") return out;
    const state = { cwd: cwd || "/", home: home || "/", rules, out, depth: 0, dynamicArgs: false, vars: /* @__PURE__ */ new Map(), visit };
    parseInto(command.length > 2e5 ? command.slice(0, 2e5) : command, state);
    if (command.length > 2e5) out.unknown = true;
  } catch {
    out.unknown = true;
  }
  out.lists = out.lists.filter((p) => !out.reads.includes(p));
  out.wholes = out.wholes.filter((p) => out.reads.includes(p));
  return out;
}

// ../kite/hooks/value-data.ts
var TEST_CARDS = {
  "stripe": [
    "36227206271667",
    "371449635398431",
    "378282246310005",
    "2223003122003222",
    "3056930009020004",
    "3530111333300000",
    "3566002020360505",
    "4000000000000002",
    "4000000000000010",
    "4000000000000028",
    "4000000000000036",
    "4000000000000044",
    "4000000000000051",
    "4000000000000069",
    "4000000000000077",
    "4000000000000085",
    "4000000000000093",
    "4000000000000101",
    "4000000000000119",
    "4000000000000127",
    "4000000000000259",
    "4000000000000341",
    "4000000000001000",
    "4000000000001091",
    "4000000000001208",
    "4000000000001976",
    "4000000000002685",
    "4000000000003055",
    "4000000000003063",
    "4000000000003097",
    "4000000000003220",
    "4000000000003238",
    "4000000000003246",
    "4000000000003253",
    "4000000000003725",
    "4000000000004954",
    "4000000000005126",
    "4000000000005423",
    "4000000000006975",
    "4000000000007726",
    "4000000000009235",
    "4000000000009979",
    "4000000000009987",
    "4000000000009995",
    "4000000001000043",
    "4000000001000050",
    "4000000001000068",
    "4000000032200000",
    "4000000320000021",
    "4000000360000006",
    "4000000400000008",
    "4000000404000038",
    "4000000404000079",
    "4000000404004816",
    "4000000404005649",
    "4000000560000004",
    "4000000760000002",
    "4000001000000000",
    "4000001120000005",
    "4000001240000000",
    "4000001520000001",
    "4000001560000002",
    "4000001580000008",
    "4000001700000003",
    "4000001880000005",
    "4000001910000009",
    "4000001960000008",
    "4000002030000002",
    "4000002080000001",
    "4000002180000000",
    "4000002330000009",
    "4000002460000001",
    "4000002500000003",
    "4000002500001001",
    "4000002500003155",
    "4000002760000008",
    "4000002760000016",
    "4000002760003184",
    "4000002920000005",
    "4000003000000030",
    "4000003440000004",
    "4000003480000005",
    "4000003560000008",
    "4000003720000005",
    "4000003720000278",
    "4000003800000008",
    "4000003800000446",
    "4000003920000003",
    "4000004280000005",
    "4000004380000004",
    "4000004400000000",
    "4000004420000006",
    "4000004580000002",
    "4000004700000007",
    "4000004840008001",
    "4000005280000002",
    "4000005540000008",
    "4000005780000007",
    "4000005910000000",
    "4000006000000066",
    "4000006040000068",
    "4000006160000005",
    "4000006200000007",
    "4000006420000001",
    "4000006430000009",
    "4000006820000007",
    "4000007020000003",
    "4000007030000001",
    "4000007050000006",
    "4000007240000007",
    "4000007520000008",
    "4000007560000009",
    "4000007640000003",
    "4000007840000001",
    "4000008260000000",
    "4000008260000075",
    "4000008260003178",
    "4000008400000027",
    "4000008400000159",
    "4000008400000407",
    "4000008400000779",
    "4000008400000795",
    "4000008400001017",
    "4000008400001280",
    "4000008400001629",
    "4000008405600003",
    "4000008580000003",
    "4000050360000001",
    "4000051230000072",
    "4000056655665556",
    "4000057640000008",
    "4000058260000005",
    "4000058400306072",
    "4000058400307872",
    "4000582600000045",
    "4000582600000094",
    "4000582600000102",
    "4000582600000110",
    "4001000360000005",
    "4001007020000002",
    "4001858821843804",
    "4054561192161907",
    "4061219946393810",
    "4100000000000019",
    "4242424242424242",
    "5062210000000009",
    "5105000300000018",
    "5105008400000002",
    "5105105105105100",
    "5200007840000022",
    "5200828282828210",
    "5200828282828897",
    "5555050360000080",
    "5555552500001001",
    "5555555555554444",
    "5555558265554449",
    "6011000990139424",
    "6011111111111117",
    "6011981111111113",
    "6026507838377928",
    "6200000000000005",
    "6200000000000047",
    "6555900000604105",
    "6205500000000000004"
  ],
  "braintree": [
    "36259600000004",
    "38520000009814",
    "371449635398431",
    "374512431123241",
    "375529658790105",
    "378282246310005",
    "378734493671000",
    "2223000048400011",
    "3530111333300000",
    "3566002020360505",
    "4000111111111115",
    "4005519200000004",
    "4009040000000009",
    "4009348888881881",
    "4012000033330026",
    "4012000033330125",
    "4012000033330224",
    "4012000033330323",
    "4012000033330422",
    "4012000033330521",
    "4012000033330620",
    "4012000033330729",
    "4012000077777777",
    "4012004338508385",
    "4012888888881881",
    "4023490000000008",
    "4111111111111111",
    "4111111111111129",
    "4217651111111119",
    "4444333322221111",
    "4500600000000061",
    "5101108206957373",
    "5105105105105100",
    "5555444433331111",
    "5555555555554444",
    "6011000990139424",
    "6011000991300009",
    "6221261111117766",
    "6223164991230014",
    "6243030000000001",
    "6304000000000000"
  ],
  "adyen": [
    "30569309025904",
    "36006666333344",
    "36070500001020",
    "135410014004955",
    "370000000000002",
    "370000000100018",
    "371449635398431",
    "2222400010000008",
    "2222400030000004",
    "2222400050000009",
    "2222400060000007",
    "2222400070000005",
    "2222410700000002",
    "2222410740360010",
    "2223000048410010",
    "2223520443560010",
    "3566111111111113",
    "3569990010095841",
    "4000020000000000",
    "4000033003300335",
    "4000060000000006",
    "4000160000000004",
    "4000180000000002",
    "4000620000000007",
    "4000640000000005",
    "4000760000000001",
    "4001020000000009",
    "4001590000000001",
    "4002690000000008",
    "4003550000000003",
    "4005519000000006",
    "4017340000000003",
    "4035501000000008",
    "4035501428146300",
    "4089670000000014",
    "4111111111111111",
    "4111111145551142",
    "4111112014267661",
    "4131840000000003",
    "4151500000000008",
    "4166676667666746",
    "4199350000000002",
    "4212345678910006",
    "4293189100000008",
    "4360000001000005",
    "4400000000000008",
    "4400002000000004",
    "4444333322221111",
    "4484600000000004",
    "4571000000000001",
    "4607000000000009",
    "4646464646464644",
    "4687380100010006",
    "4871049999999910",
    "4917610000000000",
    "4917610000000042",
    "4917610000000059",
    "4917610000000067",
    "4977949494949497",
    "4988080000000000",
    "4988438843884305",
    "5000550000000029",
    "5002510000000013",
    "5019555544445555",
    "5066991111111118",
    "5100060000000002",
    "5100081112223332",
    "5100290029002909",
    "5101180000000007",
    "5103221911199245",
    "5127880999999990",
    "5130290000000009",
    "5201281262435268",
    "5201281505129736",
    "5201281592331633",
    "5201282828366351",
    "5201282940849714",
    "5201284670717533",
    "5201285093823592",
    "5201285240624612",
    "5201285565672311",
    "5201285894912800",
    "5201285949865169",
    "5201286153771465",
    "5201286496816589",
    "5201287499052008",
    "5201288695315843",
    "5201288822696974",
    "5201289500843268",
    "5413330033003303",
    "5424000000000015",
    "5454545454545454",
    "5555341244441115",
    "5555444433331111",
    "5555555555554444",
    "5577000055770004",
    "6011111111111117",
    "6011601160116611",
    "6011609900000003",
    "6062828888666688",
    "6243030000000001",
    "6250946000000016",
    "6250947000000014",
    "6445644564456445",
    "6445645000000002",
    "6703444444444449",
    "6759000000000000",
    "6771798021000008",
    "6771798021000016",
    "8171999927660000",
    "4013250000000000006",
    "8171999900000000021"
  ],
  "authorizenet": [
    "4007000000027",
    "4012888818888",
    "38000000000006",
    "370000000000002",
    "2223000010309703",
    "2223000010309711",
    "3088000000000017",
    "4111111111111111",
    "5424000000000015",
    "6011000000000012",
    "6221499053360818",
    "6262320002000067",
    "6284480000000008"
  ],
  "razorpay": [
    "377984908869514",
    "378282246310005",
    "4239536006315640",
    "4384796827703274",
    "5267318187975449",
    "5312686556779641",
    "5421139306090628",
    "6011083327337267",
    "6594730000000001"
  ]
};
var EXAMPLE_IBANS = ["AT611904300234573201", "BE68539007547034", "CH9300762011623852957", "DE89370400440532013000", "ES9121000418450200051332", "FR1420041010050500013M02606", "GB29NWBK60161331926819", "GB82WEST12345698765432", "IT60X0542811101000000123456", "NL91ABNA0417164300"];
var GIVEN_NAMES = ["Aaliyah", "Aaron", "Abby", "Abdul", "Abel", "Abigail", "Abraham", "Adeline", "Aditi", "Aditya", "Adrian", "Ahmed", "Aidan", "Aiden", "Aisha", "Akira", "Alan", "Alana", "Albert", "Alberto", "Alejandro", "Alessandro", "Alex", "Alexander", "Alexandra", "Alexis", "Ali", "Alice", "Alicia", "Alina", "Alison", "Allison", "Alyssa", "Amanda", "Amara", "Amelia", "Amir", "Amit", "Amy", "Ana", "Anand", "Ananya", "Andre", "Andrea", "Andreas", "Andres", "Andrew", "Andy", "Angela", "Angelica", "Anil", "Anita", "Anjali", "Ann", "Anna", "Anne", "Annie", "Anthony", "Antoine", "Antonio", "Anya", "Aoi", "Arjun", "Arlo", "Arnav", "Arthur", "Arun", "Asha", "Asher", "Ashley", "Ashok", "Ashwin", "Audrey", "Aurelia", "Avery", "Ayaan", "Ayesha", "Ayumi", "Barbara", "Beatrice", "Becky", "Ben", "Benjamin", "Bennett", "Bernard", "Beth", "Bethany", "Betty", "Bianca", "Bilal", "Bob", "Bobby", "Brad", "Bradley", "Brandon", "Brenda", "Brendan", "Brian", "Brianna", "Bridget", "Brittany", "Bryan", "Caitlin", "Caleb", "Callum", "Cameron", "Camila", "Carl", "Carla", "Carlos", "Carmen", "Carol", "Caroline", "Carolyn", "Casey", "Catherine", "Cecilia", "Celia", "Charles", "Charlie", "Charlotte", "Chelsea", "Chen", "Cheng", "Chiara", "Chloe", "Chris", "Christian", "Christina", "Christine", "Christopher", "Cindy", "Claire", "Clara", "Claudia", "Cody", "Colin", "Connor", "Craig", "Cynthia", "Daisuke", "Dan", "Dana", "Daniel", "Daniela", "Danielle", "Danny", "Darius", "Darren", "Dave", "David", "Debbie", "Deborah", "Deepa", "Deepak", "Denise", "Dennis", "Derek", "Diana", "Diane", "Diego", "Dinesh", "Divya", "Dmitri", "Dominic", "Donna", "Dorothy", "Dylan", "Edward", "Eileen", "Elaine", "Eleanor", "Elena", "Eli", "Elias", "Elijah", "Elisa", "Eliza", "Elizabeth", "Ella", "Ellen", "Ellie", "Elliot", "Elliott", "Emily", "Emma", "Enzo", "Eric", "Erica", "Erik", "Erin", "Ethan", "Eva", "Evan", "Evelyn", "Ezra", "Fatima", "Felix", "Fernando", "Fiona", "Francesca", "Francis", "Freya", "Gabriel", "Gabriela", "Gabriella", "Gary", "George", "Gerald", "Gianna", "Gina", "Giovanni", "Giulia", "Greg", "Gregory", "Hailey", "Hamza", "Hana", "Hannah", "Harish", "Harry", "Haruka", "Haruto", "Hassan", "Heather", "Heidi", "Helen", "Henry", "Hina", "Hiro", "Hiroshi", "Hiroto", "Ian", "Ibrahim", "Imran", "Ingrid", "Irene", "Isaac", "Isabel", "Isabella", "Isabelle", "Ishaan", "Jacob", "Jacqueline", "Jake", "James", "Jamie", "Jane", "Janet", "Janice", "Jared", "Jason", "Javier", "Jayden", "Jean", "Jeff", "Jeffrey", "Jen", "Jenna", "Jennifer", "Jenny", "Jeremy", "Jerry", "Jess", "Jesse", "Jessica", "Jiho", "Jill", "Jim", "Jimmy", "Jing", "Joan", "Joanna", "Jodie", "Joe", "Joel", "Johann", "John", "Johnny", "Jon", "Jonah", "Jonas", "Jonathan", "Jorge", "Jose", "Joseph", "Josh", "Joshua", "Joyce", "Juan", "Judith", "Judy", "Juliana", "Julie", "Julien", "Justin", "Kaito", "Karan", "Karen", "Karim", "Karina", "Karl", "Karthik", "Kate", "Katherine", "Kathryn", "Kathy", "Katie", "Kavya", "Kayla", "Keith", "Kelly", "Kenji", "Kenneth", "Kevin", "Khalid", "Kim", "Kimberly", "Kiran", "Kristen", "Kumar", "Kyle", "Lakshmi", "Lara", "Larry", "Laura", "Lauren", "Leah", "Lee", "Lei", "Lena", "Leo", "Leon", "Leonardo", "Liam", "Lillian", "Linda", "Ling", "Lisa", "Liz", "Lorenzo", "Louis", "Louise", "Lucas", "Lucia", "Lucy", "Luis", "Luka", "Lukas", "Luke", "Lydia", "Madeline", "Mahmoud", "Malik", "Manoj", "Manuel", "Marco", "Marcus", "Margaret", "Maria", "Mariam", "Marie", "Marina", "Mario", "Marta", "Martha", "Martin", "Mary", "Mateo", "Matt", "Matteo", "Matthew", "Megan", "Mehmet", "Mei", "Melanie", "Melissa", "Mia", "Michael", "Michelle", "Miguel", "Mike", "Mila", "Ming", "Miriam", "Misaki", "Mohammad", "Mohammed", "Monica", "Muhammad", "Nadia", "Nancy", "Naomi", "Natalie", "Natasha", "Nathan", "Neha", "Nicholas", "Nick", "Nicole", "Nikhil", "Nikita", "Nina", "Nisha", "Noah", "Nora", "Olga", "Oliver", "Olivia", "Omar", "Oscar", "Owen", "Pablo", "Pamela", "Paolo", "Patricia", "Patrick", "Paul", "Paula", "Pedro", "Peter", "Philip", "Phillip", "Pierre", "Pooja", "Prakash", "Pranav", "Preeti", "Priya", "Priyanka", "Rachel", "Rafael", "Rahul", "Raj", "Rajesh", "Ramesh", "Raphael", "Ravi", "Rebecca", "Ricardo", "Richard", "Riley", "Riya", "Rob", "Robert", "Roberto", "Rohan", "Rohit", "Roman", "Ron", "Ronald", "Rosa", "Ruth", "Ryan", "Ryota", "Sabrina", "Sachin", "Sakura", "Sam", "Samantha", "Samir", "Samuel", "Sandeep", "Sandra", "Sanjay", "Santiago", "Sara", "Sarah", "Satoshi", "Scott", "Sean", "Sebastian", "Sergei", "Seth", "Sharon", "Sheila", "Shirley", "Shreya", "Shu", "Siddharth", "Simon", "Simone", "Sneha", "Sofia", "Sophia", "Sophie", "Sota", "Stefan", "Stella", "Stephanie", "Stephen", "Steve", "Steven", "Sunil", "Suresh", "Susan", "Suzanne", "Takeshi", "Takumi", "Tamara", "Tanvi", "Tanya", "Tara", "Taro", "Teresa", "Theo", "Theresa", "Thomas", "Tiffany", "Tim", "Timothy", "Tina", "Tom", "Tommy", "Tony", "Tracy", "Tyler", "Valentina", "Valeria", "Vanessa", "Varun", "Vera", "Veronica", "Vicky", "Vijay", "Vikram", "Vincent", "Vinod", "Vivek", "Wei", "Wendy", "William", "Xavier", "Xin", "Yan", "Yara", "Yasmin", "Yogesh", "Yuki", "Yuna", "Yuri", "Yusuf", "Yuto", "Zach", "Zachary", "Zara", "Zoe", "Zoey"];
var FINANCIAL_PHRASES = ["behind on payments", "debt", "debts", "financial problems", "financial strain", "financial stress", "financial trouble", "money issues", "money problems", "money troubles", "money worries", "prize money", "\u503A\u52A1", "\u50B5\u52D9", "\u623F\u8CB8", "\u623F\u8D37", "\u6B20\u6B3E", "\u8ECA\u8CB8", "\u8F66\u8D37", "\u8FD8\u6B20", "\u9084\u6B20"];
var KINSHIP = ["aunt", "auntie", "aunts", "brother", "brothers", "child", "children", "cousin", "cousins", "dad", "daughter", "daughters", "families", "family", "father", "fiance", "fiancee", "fianc\xE9", "fianc\xE9e", "grandchildren", "granddaughter", "granddaughters", "grandfather", "grandma", "grandmother", "grandpa", "grandparents", "grandson", "grandsons", "husband", "mom", "mother", "mum", "nephew", "nephews", "niece", "nieces", "parents", "partner", "sibling", "siblings", "sister", "sisters", "son", "sons", "spouse", "stepdaughter", "stepfather", "stepmother", "stepson", "uncle", "uncles", "wife"];
var NOTE_TERMS = {
  identity: ["work permit", "working permit", "employment permit", "employment authorization", "employment authorisation", "work authorization", "work authorisation", "authorization to work", "authorisation to work", "right to work", "immigration status", "immigrant status", "residency status", "permanent residency", "permanent resident", "residency permit", "residence card", "student visa", "temporary visa", "travel visa", "tourist visa", "visa status", "visa extension", "visa expired", "visa runs out", "visa was denied", "visa was rejected", "asylum interview", "asylum application", "asylum status", "citizenship application", "h-1b", "h1b", "employment visa", "\u5DE5\u4F5C\u8BB8\u53EF", "\u5DE5\u4F5C\u8A31\u53EF", "\u5DE5\u4F5C\u6388\u6743", "\u5DE5\u4F5C\u6388\u6B0A", "\u5C31\u4E1A\u8BB8\u53EF", "\u5C31\u696D\u8A31\u53EF", "\u5C45\u7559\u8BB8\u53EF", "\u5C45\u7559\u8A31\u53EF", "\u5C45\u7559\u8BC1", "\u5C45\u7559\u8B49", "\u6C38\u4E45\u5C45\u7559", "\u79FB\u6C11\u8EAB\u4EFD", "\u79FB\u6C11\u8EAB\u5206", "\u5C45\u7559\u8EAB\u4EFD", "\u5C45\u7559\u8EAB\u5206", "\u79FB\u6C11\u7533\u8BF7", "\u79FB\u6C11\u7533\u8ACB", "\u5165\u7C4D\u7533\u8BF7", "\u5165\u7C4D\u7533\u8ACB", "\u96BE\u6C11\u8EAB\u4EFD", "\u96E3\u6C11\u8EAB\u5206", "\u653F\u6CBB\u5E87\u62A4", "\u653F\u6CBB\u5E87\u8B77", "\u5DE5\u7B7E", "\u5DE5\u7C3D", "\u5DE5\u4F5C\u7B7E", "\u5DE5\u4F5C\u7C3D", "\u65C5\u884C\u8BC1", "\u65C5\u884C\u8B49", "\u6682\u4F4F\u8BC1", "\u66AB\u4F4F\u8B49", "\u6237\u7C4D", "\u6236\u7C4D", "\u56FD\u7C4D", "\u570B\u7C4D"],
  health: ["sertraline", "fluoxetine", "escitalopram", "citalopram", "paroxetine", "bupropion", "venlafaxine", "duloxetine", "trazodone", "alprazolam", "lorazepam", "clonazepam", "methylphenidate", "lithium carbonate", "quetiapine", "lamotrigine", "atorvastatin", "rosuvastatin", "simvastatin", "amlodipine", "metoprolol", "lisinopril", "losartan", "levothyroxine", "omeprazole", "pantoprazole", "amoxicillin", "azithromycin", "doxycycline", "gabapentin", "pregabalin", "prednisone", "methotrexate", "warfarin", "semaglutide", "ibuprofen", "acetaminophen", "paracetamol", "naproxen", "albuterol", "oncologist", "oncology", "cardiologist", "neurologist", "neurology", "endocrinologist", "gastroenterologist", "nephrologist", "surgeon", "orthopedist", "rheumatologist", "urologist", "gynecologist", "gynaecologist", "obstetrician", "pulmonologist", "hematologist", "haematologist", "ophthalmologist", "endoscopy", "endoscope", "endoscopic exam", "gastroscopy", "angiogram", "angioplasty", "heart bypass", "bypass surgery", "hip replacement", "knee replacement", "appendectomy", "hysterectomy", "mastectomy", "transplant surgery", "lumpectomy", "radiation treatment", "radiation therapy", "pet scan", "cat scan", "spinal tap", "blood transfusion", "blood panel", "pathology report", "ekg", "ecg", "\u820D\u66F2\u6797", "\u6C1F\u897F\u6C40", "\u827E\u53F8\u897F\u915E\u666E\u5170", "\u827E\u53F8\u897F\u915E\u666E\u862D", "\u897F\u915E\u666E\u5170", "\u897F\u915E\u666E\u862D", "\u5E15\u7F57\u897F\u6C40", "\u5E15\u7F85\u897F\u6C40", "\u4E8C\u7532\u53CC\u80CD", "\u4E8C\u7532\u96D9\u80CD", "\u5E03\u6D1B\u82AC", "\u5BF9\u4E59\u9170\u6C28\u57FA\u915A", "\u5C0D\u4E59\u91AF\u6C28\u57FA\u915A", "\u963F\u6258\u4F10\u4ED6\u6C40", "\u963F\u83AB\u897F\u6797", "\u5934\u5B62\u514B\u809F", "\u982D\u5B62\u514B\u809F", "\u7532\u6C28\u8776\u5464", "\u5DE6\u7532\u72B6\u817A\u7D20", "\u5DE6\u7532\u72C0\u817A\u7D20", "\u6C28\u6C2F\u5730\u5E73", "\u80F0\u5C9B\u7D20", "\u80F0\u5CF6\u7D20", "\u80BF\u7624\u79D1", "\u816B\u7624\u79D1", "\u5FC3\u5185\u79D1", "\u5FC3\u5167\u79D1", "\u5FC3\u810F\u79D1", "\u5FC3\u81DF\u79D1", "\u795E\u7ECF\u79D1", "\u795E\u7D93\u79D1", "\u795E\u7ECF\u5185\u79D1", "\u795E\u7D93\u5167\u79D1", "\u5185\u5206\u6CCC\u79D1", "\u5167\u5206\u6CCC\u79D1", "\u76AE\u80A4\u79D1", "\u76AE\u819A\u79D1", "\u5987\u4EA7\u79D1", "\u5A66\u7522\u79D1", "\u9AA8\u79D1", "\u80C3\u955C", "\u80C3\u93E1", "\u80A0\u955C", "\u8178\u93E1", "\u5185\u7AA5\u955C", "\u5167\u7ABA\u93E1", "\u6D3B\u68C0", "\u6D3B\u6AA2", "\u7A7F\u523A", "\u5FC3\u810F\u642D\u6865", "\u5FC3\u81DF\u642D\u6A4B", "\u9611\u5C3E\u5207\u9664", "\u95CC\u5C3E\u5207\u9664", "\u5207\u7247\u68C0\u67E5", "\u5207\u7247\u6AA2\u67E5", "\u9A8C\u8840", "\u9A57\u8840", "\u653E\u5C04\u6CBB\u7597", "\u653E\u5C04\u6CBB\u7642"],
  salary: ["take-home pay", "take home pay", "monthly income", "yearly income", "annual income", "net pay", "gross pay", "weekly pay", "hourly wage", "monthly pay", "base wage", "monthly wages", "yearly salary", "paycheck", "paycheque", "\u5E95\u85AA", "\u65F6\u85AA", "\u6642\u85AA", "\u65E5\u85AA", "\u5468\u85AA", "\u9031\u85AA", "\u7A0E\u540E\u6536\u5165", "\u7A05\u5F8C\u6536\u5165", "\u7A0E\u524D\u6536\u5165", "\u7A05\u524D\u6536\u5165"],
  money: ["credit score", "credit rating", "credit report", "credit history", "fico", "fico score", "overdraft", "overdrawn", "late payments", "missed payments", "in arrears", "debt collector", "debt collectors", "collection agency", "outstanding balance", "loan default", "loan repayments", "repayments", "missed a payment", "missed my payment", "defaulted on", "payday loan", "behind on rent", "\u4FE1\u7528\u5206", "\u4FE1\u7528\u79EF\u5206", "\u4FE1\u7528\u8BC4\u5206", "\u4FE1\u7528\u8A55\u5206", "\u4FE1\u7528\u8BB0\u5F55", "\u4FE1\u7528\u7D00\u9304", "\u4FE1\u7528\u62A5\u544A", "\u4FE1\u7528\u5831\u544A", "\u5F81\u4FE1", "\u5FB5\u4FE1", "\u903E\u671F\u8FD8\u6B3E", "\u903E\u671F\u9084\u6B3E", "\u903E\u671F\u8BB0\u5F55", "\u8D1F\u503A", "\u8CA0\u50B5", "\u6B20\u503A", "\u6B20\u50B5", "\u6B20\u94B1", "\u6B20\u9322", "\u5916\u503A", "\u5916\u50B5", "\u6B20\u8D37", "\u4E2A\u4EBA\u7834\u4EA7", "\u500B\u4EBA\u7834\u7522", "\u900F\u652F", "\u50AC\u6536", "\u50AC\u503A", "\u50AC\u50B5", "\u7F51\u8D37", "\u7DB2\u8CB8", "\u6D88\u8D39\u8D37", "\u6D88\u8CBB\u8CB8", "\u501F\u6B3E", "\u8FD8\u4E0D\u8D77\u8D37\u6B3E", "\u8FD8\u4E0D\u4E0A\u8D37\u6B3E", "\u8FD8\u4E0D\u6E05\u503A\u52A1"],
  legal: ["picked up for burglary", "picked up for robbery", "picked up for possession", "picked up for theft", "picked up for assault", "picked up for fraud", "picked up for shoplifting", "picked up by the police", "picked up by police", "picked up on a warrant", "driving drunk", "drunk driving", "driving under the influence", "driving while intoxicated", "taken into custody", "police custody", "detained", "booked for assault", "booked for theft", "arrest warrant", "criminal charges", "criminal case", "criminal trial", "arraignment", "arraigned", "indicted", "indictment", "due back in court", "court appearance", "court summons", "summoned to court", "appear in court", "appearing in court", "go to court", "went to court", "due before a judge", "brought before a judge", "appear before a judge", "appear before the judge", "see a judge", "before the judge", "sentenced to", "on bail", "posted bail", "out on bond", "plea deal", "pleaded not guilty", "pled not guilty", "\u9152\u9A7E", "\u9152\u99D5", "\u9189\u9A7E", "\u9189\u99D5", "\u88AB\u6355", "\u62D8\u6355", "\u88AB\u8B66\u5BDF\u5E26\u8D70", "\u88AB\u8B66\u65B9\u5E26\u8D70", "\u4E0A\u5EAD", "\u5EAD\u5BA1", "\u5EAD\u5BE9", "\u4FDD\u91CA", "\u4FDD\u91CB", "\u53D6\u4FDD\u5019\u5BA1", "\u53D6\u4FDD\u5019\u5BE9", "\u6709\u671F\u5F92\u5211", "\u5211\u4E8B\u6307\u63A7", "\u8BC8\u9A97\u6307\u63A7", "\u8A50\u9A19\u6307\u63A7", "\u63D0\u5BA1", "\u63D0\u5BE9", "\u4F20\u5524", "\u50B3\u559A", "\u7ACB\u6848\u8C03\u67E5", "\u7ACB\u6848\u8ABF\u67E5", "\u8BA4\u7F6A", "\u8A8D\u7F6A", "\u8BA4\u7F5A", "\u8A8D\u7F70"],
  family: ["father-in-law", "mother-in-law", "sister-in-law", "brother-in-law", "son-in-law", "daughter-in-law", "parents-in-law", "in-laws", "father in law", "mother in law", "sister in law", "brother in law", "stepfather", "stepmother", "funeral", "memorial service", "bereavement", "bereavement leave", "death in the family", "passed away", "family loss", "\u5CB3\u7236", "\u5CB3\u6BCD", "\u516C\u5A46", "\u516C\u516C", "\u5A46\u5A46", "\u4E08\u6BCD\u5A18", "\u8001\u4E08\u4EBA", "\u5AC2\u5B50", "\u59D0\u592B", "\u5F1F\u5AB3", "\u59B9\u592B", "\u7956\u7236", "\u7956\u6BCD", "\u846C\u793C", "\u846C\u79AE", "\u8FFD\u60BC\u4F1A", "\u8FFD\u60BC\u6703", "\u4E27\u793C", "\u55AA\u79AE", "\u4E27\u4E8B", "\u55AA\u4E8B", "\u4E27\u5047", "\u55AA\u5047", "\u53BB\u4E16", "\u8FC7\u4E16", "\u904E\u4E16", "\u75C5\u901D", "\u79BB\u4E16", "\u96E2\u4E16", "\u5B88\u7075", "\u5B88\u9748", "\u5954\u4E27", "\u5954\u55AA", "\u4E0B\u846C", "\u529E\u540E\u4E8B", "\u8FA6\u5F8C\u4E8B"],
  personal: ["another job offer", "giving notice", "put in my notice", "put in her notice", "put in his notice", "put in their notice", "leaving my job", "leaving her job", "leaving his job", "leaving their job", "was let go", "got laid off", "\u53E6\u8C0B\u9AD8\u5C31", "\u53E6\u8B00\u9AD8\u5C31", "\u51C6\u5907\u8D70\u4EBA", "\u6E96\u5099\u8D70\u4EBA", "\u804C\u4E1A\u5026\u6020", "\u8077\u696D\u5026\u6020", "\u5DE5\u4F5C\u5026\u6020"]
};
var PERSON_RULES = {
  business: ["in revenue", "of revenue", "ad revenue", "advertising revenue", "sales revenue", "subscription revenue", "in sales", "in profit", "in profits", "in subscriptions", "in advertising", "in ads", "arr", "mrr", "downloads", "visitors", "page views", "\u5E7F\u544A\u8D39", "\u5E7F\u544A\u6536\u5165", "\u8425\u6536", "\u9500\u552E\u989D", "\u6D41\u6C34", "\u79DF\u91D1", "\u6761\u6D88\u606F", "\u7B14\u4EA4\u6613", "\u6B21\u8BF7\u6C42", "\u6B21\u8C03\u7528", "\u4E2A\u7528\u6237", "\u6B21\u8BBF\u95EE", "\u6761\u6570\u636E", "\u53F0\u8BBE\u5907", "\u5E94\u7528\u6BCF\u6708", "\u4EA7\u54C1\u6BCF\u6708", "\u8FD9\u5BB6\u516C\u53F8\u6BCF\u6708", "\u7F51\u7AD9\u6BCF\u6708", "\u5E73\u53F0\u6BCF\u6708"],
  immigration: ["renewing", "renewal", "renewed", "denied", "expired", "expires", "runs out", "expiring", "waiting on", "waiting for", "applied for", "pending", "got approved", "granted", "\u7EED\u7B7E", "\u7E8C\u7C3D", "\u8FC7\u671F", "\u904E\u671F", "\u5230\u671F", "\u7533\u8BF7\u4E86", "\u7533\u8ACB\u4E86", "\u88AB\u62D2", "\u6CA1\u6279", "\u529E\u597D", "\u8FA6\u597D", "\u6301\u6709", "\u62FF\u5230", "\u5BA1\u6279\u4E2D", "\u5EF6\u671F", "\u66F4\u65B0"],
  experience: ["had surgery", "had a biopsy", "had an operation", "after surgery", "having surgery", "underwent", "admitted to", "back on", "been on", "prescribed", "started taking", "recovering from", "going in for", "off for", "going to court", "appearing in court", "in collections", "took sick leave", "got fired", "laid off", "\u505A\u5B8C", "\u505A\u4E86", "\u8981\u505A", "\u505A\u624B\u672F", "\u505A\u624B\u8853", "\u624B\u672F\u540E", "\u624B\u8853\u5F8C", "\u590D\u8BCA", "\u8907\u8A3A", "\u670D\u7528", "\u4F4F\u9662", "\u51FA\u9662", "\u53BB\u4E16", "\u8FC7\u4E16", "\u904E\u4E16", "\u88AB\u6355", "\u51FA\u5EAD", "\u5230\u671F", "\u53BB\u770B"],
  organizations: ["it", "that", "this", "which", "app", "site", "team", "store", "product", "service", "business", "bot", "company", "platform", "website", "startup", "shop", "tool", "system", "model", "game", "project", "organization", "brand", "channel", "server", "plugin", "application", "client", "agency", "studio", "software", "department", "division", "group"],
  form: ["form", "forms", "\u7533\u8BF7\u8868", "\u7533\u8ACB\u8868"],
  interfaces: ["app", "apps", "label", "labels", "component", "components", "report generator", "application form", "reminder service", "widget", "calculator", "validation", "schema", "workflow", "dropdown", "parser", "input field", "service", "endpoint", "\u9009\u9879", "\u5B57\u6BB5", "\u63A7\u4EF6", "\u8868\u5355", "\u6A21\u5757", "\u670D\u52A1", "\u63A5\u53E3", "\u6A21\u578B", "\u7EC4\u4EF6", "\u8FDB\u5EA6\u6761"],
  first: ["i", "my", "mine", "me", "myself", "we", "our", "ours", "us", "ourselves", "\u6211"],
  pronoun: ["he", "she", "him", "her", "his", "hers", "himself", "herself", "you", "your", "yours", "they", "them", "their", "theirs", "\u4ED6", "\u5979", "\u4F60", "\u4ED6\u4EEC", "\u5979\u4EEC", "\u4ED6\u5011", "\u5979\u5011", "\u81EA\u5DF1", "someone", "somebody", "themselves", "themself", "yourself", "yourselves", "\u60A8"],
  relation: ["friend", "landlord", "accountant", "boss", "\u5BB6\u4EBA", "\u5BB6\u91CC", "\u5BB6\u88E1", "\u8001\u5A46", "\u8001\u516C", "\u59BB\u5B50", "\u4E08\u592B", "\u7231\u4EBA", "\u611B\u4EBA", "\u513F\u5B50", "\u5152\u5B50", "\u5973\u513F", "\u5973\u5152", "\u7238\u7238", "\u5988\u5988", "\u5ABD\u5ABD", "\u7236\u6BCD", "\u7238\u5988", "\u7238\u5ABD", "\u623F\u4E1C", "\u623F\u6771", "\u8001\u677F", "\u8001\u95C6", "\u670B\u53CB", "\u59D0\u59D0", "\u54E5\u54E5", "\u59B9\u59B9", "\u5F1F\u5F1F", "\u7237\u7237", "\u723A\u723A", "\u5976\u5976", "\u5916\u5A46", "\u5916\u516C", "\u59E5\u59E5", "\u59E5\u7237", "\u6BCD\u4EB2", "\u6BCD\u89AA", "\u7236\u4EB2", "\u7236\u89AA", "\u59BB", "\u5B50\u4F9B"],
  objects: ["job", "jobs", "page", "pages", "screen", "screens", "object", "objects", "record type", "option", "options", "setting", "setting up", "policy", "policies", "pilot", "pilots", "feature", "features", "portal launch", "process", "processor", "system", "systems", "bands", "range", "ranges", "quotes", "quote", "calculator", "officers", "formulas", "listings", "marketplace", "permissions", "rules", "reminders", "requests", "status", "listing", "application form", "model", "client", "reporting", "scheduler", "portal page", "filter", "type", "rates", "rate change", "roll", "scheduling", "origination fees", "role", "roles", "due dates", "parser", "loader", "module", "\u5B57\u6BB5", "\u9875\u9762", "\u9801\u9762", "\u653F\u7B56", "\u5236\u5EA6", "\u8BD5\u70B9", "\u8A66\u9EDE", "\u529F\u80FD", "\u63D0\u9192", "\u6302\u53F7\u63A5\u53E3", "\u639B\u865F\u4ECB\u9762", "\u7BA1\u7406", "\u4E1A\u52A1", "\u6A21\u5757", "\u6A21\u7D44", "\u72B6\u6001", "\u72C0\u614B", "\u5229\u7387\u8BA1\u7B97", "\u914D\u7F6E", "\u8303\u56F4", "\u7BC4\u570D", "\u62A5\u4EF7", "\u5831\u50F9", "\u533A\u95F4", "\u5340\u9593", "\u89C4\u5219", "\u898F\u5247", "portal rollout", "service", "services", "endpoints", "endpoint", "widget", "tracker", "ui", "template", "workflow", "\u5E94\u7528", "\u7CFB\u7EDF", "\u6D41\u7A0B", "\u4EFB\u52A1", "\u4EFB\u52A1\u8C03\u5EA6", "\u5C55\u793A", "\u6302\u53F7\u7CFB\u7EDF", "\u5B50\u7CFB\u7EDF", "\u6309\u94AE", "booking app", "calendar app", "app supports", "icon", "icons", "logo", "spelling", "translation", "directory", "dropdown", "forms", "tool", "tools", "report generator", "data model", "report endpoint", "search", "pricing", "table", "dashboard", "schema", "referral portal", "hearing portal", "reminder service", "\u7EC4\u4EF6", "\u5DE5\u5177", "\u6A21\u578B", "\u63A7\u4EF6", "\u677F\u5757", "\u5206\u7C7B", "\u9078\u9805", "\u9009\u9879", "\u7B5B\u9009\u5668", "\u8BA1\u7B97\u5668", "\u6362\u7B97\u5668", "\u8BD5\u7B97\u9875", "\u4E0B\u62C9\u6846", "\u5224\u4F8B\u5E93", "\u7EDF\u8BA1\u56FE", "\u79F0\u8C13", "\u7BC0\u6D3B\u52D5", "\u8282\u6D3B\u52A8", "\u8282\u70B9", "\u4EBA\u5458\u7BA1\u7406", "\u95EE\u5377", "\u5165\u53E3", "\u63A8\u9001", "\u6A21\u677F", "\u5217\u8868", "\u5BA1\u6279", "\u6587\u6848", "\u8FDB\u5EA6\u6761", "\u751F\u6210\u5668", "\u9884\u7EA6\u7CFB\u7EDF", "\u626B\u63CF\u5DE5\u5177", "\u6392\u73ED\u5DE5\u5177", "\u6392\u671F\u6A21\u5757", "\u6392\u671F\u7CFB\u7EDF", "\u68C0\u7D22", "\u67E5\u8BE2", "\u4EBA\u6578", "\u4EBA\u6570", "\u7A3D\u6838", "\u8BF4\u660E\u4E66", "\u7684\u8BF4\u660E\u4E66", "\u7684\u8BE6\u60C5\u9875", "\u89D2\u8272", "\u7684\u7FFB\u8BD1", "\u62A5\u8868", "\u8868\u5355", "\u63A5\u53E3", "\u670D\u52A1", "\u5E73\u53F0", "\u6307\u5357", "\u5242\u91CF\u8868", "\u5206\u7EC4", "\u8868\u683C", "\u8F6F\u4EF6", "\u95E8\u6237", "\u9762\u677F", "\u6570\u636E\u8868", "\u56FE\u6807", "\u65E5\u5386"],
  generic: ["users", "a user", "each user", "any user", "user can", "user may", "user should", "user must", "as a user", "customers", "applicants", "candidates", "clients", "employers", "user uploads", "user downloads", "user adds", "user requests", "user submits", "user is able", "user is required", "employees", "every employee", "each employee", "any employee", "each patient", "every patient", "each applicant", "\u7528\u6237\u6709\u6743", "\u6240\u6709\u4EBA", "\u6BCF\u4F4D", "\u6BCF\u540D", "\u5458\u5DE5\u53EF", "\u5458\u5DE5\u80FD", "\u60A3\u8005\u53EF", "\u7BA1\u7406\u5458\u53EF", "\u6240\u6709\u5458\u5DE5", "\u5458\u5DE5\u5FC5\u987B", "is displayed", "are displayed", "is required", "are required", "user sees", "user selects", "user enters", "user views", "user clicks", "\u7528\u6237\u53EF\u4EE5", "\u7528\u6236\u53EF\u4EE5", "\u7528\u6237\u53EF", "\u7528\u6236\u53EF", "\u7528\u6237\u80FD", "\u7528\u6236\u80FD", "\u7528\u6237\u5E94", "\u7528\u6237\u5FC5\u987B", "\u7528\u6237\u4E0A\u4F20", "\u7528\u6237\u4E0B\u8F7D", "\u6BCF\u4E2A\u7528\u6237", "\u6240\u6709\u7528\u6237", "each customer", "end user", "user shall", "users may", "users must", "any patient", "all patients", "any applicant", "all staff", "all accounts", "every account", "a customer", "any customer", "\u6240\u6709\u5BA2\u6237", "\u4EFB\u610F\u7528\u6237", "\u6BCF\u4E2A\u5BA2\u6237"],
  work: ["band", "policy", "policies", "process", "workflow", "feature", "features", "page", "pages", "requirement", "required", "reminders", "template", "templates", "platform", "system", "support for", "allow", "allows", "enable", "enables", "implement", "implemented", "renamed", "rename", "migrate", "computed", "stored", "grouped", "checkout", "on submit", "\u6309\u5929", "\u5BA2\u6237", "\u8981\u6C42", "\u5E94\u8BE5", "\u652F\u6301", "\u5141\u8BB8", "\u529F\u80FD", "\u4EA7\u54C1", "\u4FEE\u4E86", "\u6539\u6210", "\u5B58\u50A8", "\u7B97\u91CD", "\u5B58\u5165", "\u5BF9\u63A5", "\u751F\u6210", "double-counted", "normalized", "paged", "refactor", "config loader", "we store", "we support", "we offer", "we provide", "we allow", "we require", "we collect", "we use", "we track", "we display", "we calculate", "we send", "we generate", "we create", "we added", "we built", "serves", "our product", "store the", "hospital app", "clinic app", "\u7CFB\u7EDF\u4F1A", "\u7CFB\u7EDF\u5C06", "\u53EF\u4EE5\u67E5\u770B", "\u53EF\u4EE5\u4E0B\u8F7D", "\u958B\u767C\u4E86", "\u5F00\u53D1\u4E86", "\u4E0A\u4F20\u5165\u53E3", "servers", "patients", "scheduled job", "postgres", "spreadsheet", "payroll code", "emailed after", "automatically generated", "recurring job", "reminder", "button", "package", "settings", "columns", "must be", "should be", "not supported", "integration", "tracking", "requirements", "\u53EF\u9009", "\u5B9A\u65F6", "\u63D0\u9192", "\u7BA1\u7406\u7CFB\u7EDF", "\u6388\u6743", "\u547D\u4EE4", "\u7528\u6237\u7AEF", "\u5B58\u5230", "\u4E0B\u8F7D", "\u81EA\u52A8\u751F\u6210", "\u5BF9\u5E94", "\u6C47\u603B", "can view", "can see", "can access", "can download", "can upload", "user wants", "user has to", "must submit", "must provide", "must include", "admins", "administrators", "\u7BA1\u7406\u5458", "\u7528\u6237\u9700\u8981", "we moved", "we deployed", "we shipped", "we updated", "we changed", "we maintain", "we process", "we handle", "we validate", "we accept", "we build", "we developed", "we rolled out", "we log", "we save", "we removed", "we need to support", "we need to add", "we implemented", "i implemented", "i deployed", "i refactored", "i added", "i shipped", "i migrated", "i configured", "i changed the default", "\u7528\u6237\u80FD", "\u6211\u4EEC\u63D0\u4F9B", "\u6211\u4EEC\u652F\u6301", "\u6211\u4EEC\u5F00\u53D1", "\u6211\u4EEC\u51B3\u5B9A", "\u6211\u4EEC\u65B0\u589E", "\u6211\u4EEC\u9700\u8981\u652F\u6301", "\u6211\u4EEC\u8981\u652F\u6301", "\u6211\u4EEC\u5B9E\u73B0", "\u6211\u5B9E\u73B0", "\u6211\u6DFB\u52A0", "\u6211\u65B0\u589E", "\u6211\u4FEE\u590D", "\u6211\u4FEE\u597D\u4E86", "\u6211\u90E8\u7F72", "\u6211\u4FEE\u6539\u4E86", "\u6211\u4EEC\u4E0A\u7EBF", "\u6211\u4EEC\u628A", "\u9875\u9762", "\u8BBE\u8BA1", "\u89C4\u8303", "\u793A\u4F8B", "merged the", "validation bug", "family tree", "relationship dropdown", "category dropdown", "scheduling software", "implements", "maintains the", "maintain the", "maintains a", "maintain a", "they built", "they implemented", "\u79F0\u8C13", "\u914D\u7F6E\u9879", "app supports", "demo of", "fixed the", "debugging the", "tested the", "testing the", "release notes", "customer personas", "product search", "in the schema", "to the schema", "\u6D4B\u8BD5\u73AF\u5883", "\u836F\u54C1\u4E0B\u62C9", "\u6392\u73ED\u5DE5\u5177", "\u62DB\u8058\u5E7F\u544A", "\u4EBA\u4E8B\u62A5\u8868", "\u5BA2\u670D\u673A\u5668\u4EBA", "\u6587\u6848\u8BC4\u5BA1", "\u804C\u4F4D\u63A8\u8350", "\u8D26\u53F7\u56DE\u6536", "\u8BF7\u5047\u8868\u5355", "\u7EDF\u8BA1\u56FE", "\u9009\u62E9\u5668", "\u5BB6\u8C31\u8F6F\u4EF6", "\u6170\u95EE\u8BDD\u672F", "\u8054\u7CFB\u4EBA\u5217\u8868", "\u4E0B\u62C9\u5217\u8868", "\u8BCD\u5178", "\u9ED8\u8BA4\u503C", "\u4FEE\u6539\u5B57\u6BB5", "\u8BC4\u5BA1\u4E00\u4E0B", "\u793A\u4F8B\u503C", "\u8BBE\u8BA1\u7A3F", "\u91CD\u6784", "\u8C03\u6574\u5E03\u5C40", "\u8BF4\u660E\u6587\u5B57", "\u5E2E\u52A9\u6587\u672C", "\u8FDB\u5EA6\u6761", "\u6A21\u677F\u5E93", "\u4EA7\u54C1\u7ECF\u7406", "\u641C\u7D22\u7ED3\u679C", "\u8054\u7CFB\u4EBA\u7C7B\u578B", "\u4EB2\u5C5E\u79F0\u8C13", "\u5BA1\u6279\u6A21\u677F", "\u533B\u751F\u5217\u8868", "\u836F\u623F\u6570\u636E\u5E93"],
  health: ["appointment", "dentist on", "doctor said", "seen a doctor", "doctor's office", "dialysis", "medication:", "visit", "visits", "visiting", "on-call", "check-up", "cleaning", "sessions", "rescheduled", "moved", "admitted", "hospitalized", "hospital stay", "in hospital", "in the hospital", "to the hospital", "from the hospital", "hospital bills", "for surgery", "had surgery", "after surgery", "after the surgery", "went to", "recovery", "recovering", "treatment", "undergoing", "diagnosed", "prescribed", "takes", "taking", "on medication", "ran out", "refill ready", "prescription is ready", "sent the invoice", "ready at the pharmacy", "lab results", "lab result", "blood work", "showed", "diagnosis", "injury", "injured", "health scare", "blood pressure", "twice a week", "medical leave", "mental health leave", "mental health day", "complications", "medication changed", "\u5C31\u8BCA", "\u68C0\u67E5", "\u6AA2\u67E5", "\u53BB\u533B\u9662", "\u53BB\u91AB\u9662", "\u5728\u533B\u9662", "\u5728\u91AB\u9662", "\u53BB\u8BCA\u6240", "\u53BB\u8A3A\u6240", "\u505A\u5B8C", "\u505A\u624B\u672F", "\u505A\u624B\u8853", "\u4F4F\u9662", "\u51FA\u9662", "\u786E\u8BCA", "\u78BA\u8A3A", "\u6CBB\u7597", "\u6CBB\u7642", "\u590D\u67E5", "\u5FA9\u67E5", "\u590D\u8BCA", "\u8907\u8A3A", "\u56DE\u8BCA", "\u770B\u75C5", "\u53BB\u770B", "\u533B\u751F\u8BF4", "\u91AB\u751F\u8AAA", "\u533B\u751F\u5EFA\u8BAE", "\u91AB\u751F\u5EFA\u8B70", "\u4F53\u68C0\u62A5\u544A", "\u9AD4\u6AA2\u5831\u544A", "\u67E5\u51FA", "\u6302\u53F7", "\u53D1\u70E7", "\u767C\u71D2", "\u8840\u538B", "\u8840\u58D3", "\u7ED3\u679C", "\u7D50\u679C", "\u770B\u5FC3\u7406", "\u5904\u65B9\u836F", "\u6025\u8BCA", "\u6025\u8A3A", "\u5F97\u4E86", "\u504F\u9AD8", "\u7EA6\u5728", "\u7D04\u5728", "\u8BF7\u5047", "\u8ACB\u5047", "\u590D\u53D1", "\u5FA9\u767C", "\u75C5\u5386", "\u75C5\u6B77", "\u75C5\u9662\u3067", "\u75C5\u9662\u306B", "\u5165\u9662", "\u53D7\u8A3A", "hospital portal login", "physio says", "dentist appointment", "doctor appointment", "surgery scheduled", "\u4E0B\u5348 dentist", "like therapy", "follow-up", "went in for", "got back from", "came back", "discharged", "\u624B\u672F\u540E", "\u521A\u505A", "\u5316\u9A8C\u5355", "\u6D3B\u68C0", "\u624B\u672F\u5B89\u6392", "\u53BB\u590D\u67E5", "\u4F4F\u4E86\u9662", "\u53BB\u770B\u4E86", "\u505A\u4E86", "saw the", "going in for", "started taking", "switched from", "put me on", "booked for", "underwent", "recovering from", "had a biopsy", "had an mri", "had an endoscopy", "had a hip replacement", "went for", "scheduled for", "seeing the", "seeing my", "seeing a", "seeing an", "been on", "back on", "started on", "put on", "switched to", "took my", "came off", "stopped taking", "side effects", "follow up with", "\u5403\u4E86", "\u5728\u5403", "\u5F97\u5403", "\u670D\u7528", "\u670D\u836F", "\u670D\u85E5", "\u521A\u670D", "\u958B\u4E86\u85E5", "\u5F00\u4E86\u836F", "\u53BB\u505A", "\u8FC7\u654F", "\u904E\u654F", "\u526F\u4F5C\u7528", "\u672F\u540E", "\u8853\u5F8C", "\u8981\u505A", "\u62A5\u544A\u51FA\u6765", "\u5831\u544A\u51FA\u4F86"],
  money: ["loan payment", "loan got approved", "loan approved", "mortgage closing", "w-2 form", "brokerage acct", "credit card number", "cvv", "pin", "password", "paying off", "payment bounced", "paid", "overdraft", "refinance", "refinancing", "statement", "statements", "landlord", "stolen", "compromised", "suspicious charge", "declined", "fraud alert", "filed", "refund", "paperwork", "wrong tax code", "tax documents", "bank called", "bank sent", "sent the invoice", "send the invoice", "prefers invoices", "salary deposit", "credit card limit", "rate locked", "is due", "rent was late", "rent is late", "insurance", "to rent", "invoice number", "invoices go out", "behind on", "wire transfer to", "pay stubs", "debt", "debts", "worries", "prize money", "earned", "won", "\u8FD8\u6B3E", "\u9084\u6B3E", "\u8D37\u6B3E\u4E70", "\u529E\u8D37\u6B3E", "\u8FD8\u8D37\u6B3E", "\u623F\u79DF", "\u623F\u8D37", "\u623F\u8CB8", "\u8F66\u8D37", "\u8ECA\u8CB8", "\u8FD8\u6B20", "\u6B20\u6B3E", "\u9000\u7A0E", "\u9000\u7A05", "\u8FD8\u6CA1\u8FD8", "\u5F02\u5E38\u6D88\u8D39", "\u94F6\u884C\u5BF9\u8D26\u5355", "\u529E\u4FE1\u7528\u5361", "\u5230\u671F", "\u5230\u8D26", "\u5230\u5E33", "\u6BCF\u6708", "\u6DA8\u4E86", "\u6F32\u4E86", "credit score dropped", "credit score fell", "missed a payment", "in debt", "defaulted on", "fell to", "dropped to", "score is", "went down", "went up", "late fees", "in arrears", "in collections", "missed payments", "overdrawn", "\u903E\u671F", "\u8DCC\u5230", "\u964D\u5230", "\u964D\u81F3", "\u8FD8\u6E05", "\u8FD8\u4E0D\u8D77", "\u672A\u8FD8", "\u8FD8\u4E0D\u4E0A", "\u6CA1\u94B1\u8FD8", "\u50AC\u503A", "\u6B20\u94B1", "\u8D1F\u503A", "\u8CA0\u50B5", "\u501F\u4E86"],
  salary: ["\u5DE5\u8D44\u6761", "\u5DE5\u8CC7\u689D", "salary deposit", "salary review", "got paid", "\u53D1\u5DE5\u8D44", "\u9886\u5DE5\u8D44", "\u62FF\u5230\u5DE5\u8D44", "\u85AA\u6C34\u5230\u8D26", "salary bump", "salary negotiation", "comp review", "negotiating comp", "offer letter", "compensation adjustment", "bonus came in", "annual bonus", "signing bonus", "bonus payout lands", "pay stubs", "pay stub", "pay slip", "vest", "vests", "overtime", "\u85AA\u8D44\u8C03\u6574", "\u8C08\u85AA", "\u8AC7\u85AA", "\u63A8\u8FDF\u53D1\u653E", "\u665A\u53D1", "\u5C11\u53D1", "\u53D1\u4E86", "\u5230\u8D26", "\u5230\u5E33", "\u6DA8\u4E86", "\u6F32\u4E86", "\u6BCF\u6708", "\u6BCF\u4E2A\u6708", "\u6BCF\u5C0F\u6642", "\u6BCF\u5C0F\u65F6", "\u5F52\u5C5E", "\u6B78\u5C6C", "\u5E74\u6536\u5165", "\u6708\u6536\u5165", "\u62D6\u6B20", "salary expectation", "net pay", "monthly pay", "gross pay", "gets paid", "getting paid", "take-home pay", "take home pay", "paycheck", "paycheque", "monthly income", "\u5E74\u85AA", "\u6708\u85AA", "\u5E95\u85AA", "\u65F6\u85AA", "\u6642\u85AA"],
  legal: ["custody", "will signing", "court date", "court hearing", "in court", "probation ends", "arrest", "filed for", "filing for", "immigration", "settlement", "separation terms", "non-compete", "landlord", "previous employer", "former employer", "lawyer is", "lawyer says", "lawyer emailed", "meeting the lawyer", "pleaded guilty", "charged with", "appealing", "\u5408\u540C\u7684\u4E8B", "\u6211\u7B7E\u7684", "\u5F00\u5EAD", "\u958B\u5EAD", "\u88AB\u544A", "\u8BC9\u8BBC\u6750\u6599", "\u8A34\u8A1F\u6750\u6599", "\u7F13\u5211", "\u7DE9\u5211", "\u4F20\u7968", "\u50B3\u7968", "\u51FA\u5EAD", "\u5F8B\u5E08\u8BF4", "\u5F8B\u5E2B\u8AAA", "\u6253\u7535\u8BDD", "\u8DDF\u5F8B\u5E08", "\u79DF\u623F", "\u52B3\u52A8\u4EF2\u88C1", "\u5BA1\u7406", "\u627E\u4E86\u5F8B\u5E08", "picked up for", "picked up by", "arraignment", "arraigned", "on bail", "posted bail", "go to court", "went to court", "appear before", "appear in court", "drunk driving", "driving drunk", "driving under the influence", "facing charges", "facing criminal charges", "taken into custody", "arrest warrant", "detained", "indicted", "sentenced to", "\u4E0A\u5EAD", "\u88AB\u5224", "\u5EAD\u5BA1", "\u5EAD\u5BE9", "\u4FDD\u91CA", "\u4FDD\u91CB", "\u88AB\u6355", "\u9152\u9A7E", "\u9152\u99D5", "\u9189\u9A7E", "\u9189\u99D5", "\u8B66\u65B9", "\u8B66\u5BDF", "\u7ACB\u6848\u8C03\u67E5", "\u906D\u5230"],
  family: ["the kids", "as a kid", "kids are", "kid is", "kids alternate", "kids loved", "kids have", "kids today", "kids on", "kids at", "kids to", "two kids", "three kids", "kids' school", "pick up", "picks up", "picking up", "pickup", "daycare closed", "daycare closes", "daycare posts", "parent-teacher", "nanny quit", "nanny starts", "nanny is", "babysitter", "adoption", "married", "marriage", "wedding", "honeymoon", "family gathering", "family dinner", "family photos", "\u5BB6\u957F\u4F1A", "\u5BB6\u9577\u6703", "\u63A5\u5B69\u5B50", "\u5E26\u5A03", "\u5E36\u5A03", "\u5E7C\u513F\u56ED", "\u5E7C\u5152\u5712", "\u53D1\u70E7", "\u767C\u71D2", "\u751F\u75C5", "\u5B66\u6821", "\u5B78\u6821", "\u5E74\u7EA7", "\u5E74\u7D1A", "\u966A\u5B69\u5B50", "\u7ED3\u5A5A", "\u7D50\u5A5A", "\u5A5A\u793C", "\u5A5A\u79AE", "\u653E\u5047", "\u53BB\u533B\u9662", "\u8D39\u7528", "\u8BF7\u5047", "\u8ACB\u5047", "school trip", "funeral", "bereavement", "passed away", "death in the family", "lost my", "lost their", "died", "\u846C\u793C", "\u846C\u79AE", "\u53BB\u4E16", "\u8FC7\u4E16", "\u904E\u4E16", "\u75C5\u901D", "\u79BB\u4E16", "\u96E2\u4E16", "\u4E27\u4E8B", "\u55AA\u4E8B", "\u4E27\u5047", "\u55AA\u5047", "\u8FFD\u60BC\u4F1A", "\u8FFD\u60BC\u6703", "\u529E\u540E\u4E8B", "\u8FA6\u5F8C\u4E8B", "\u4E0B\u846C", "\u5954\u4E27", "\u5954\u55AA", "\u5B88\u7075", "\u5B88\u9748"],
  personal: ["resigning", "resignation", "quit my job", "i'm quitting", "two weeks notice", "two weeks' notice", "leaving the company", "leaving the team", "job offer", "out sick", "called in sick", "sick leave", "divorce", "broke up", "breakup", "burned out", "burnt out", "laid off", "gave notice", "job loss", "got fired", "\u88AB\u8F9E\u9000", "\u88AB\u89E3\u96C7", "\u88AB\u5F00\u9664", "\u8F9E\u804C", "\u8FAD\u8077", "\u8F9E\u5448", "\u8FAD\u5448", "\u79BB\u804C", "\u96E2\u8077", "\u79BB\u5A5A", "\u96E2\u5A5A", "\u5206\u624B", "\u5931\u4E1A", "\u5931\u696D", "\u88AB\u88C1", "\u8DF3\u69FD", "\u5BB6\u91CC\u6709\u4E8B", "\u8BF7\u75C5\u5047", "\u751F\u75C5", "\u522B\u8DDF\u522B\u4EBA\u8BF4", "burnout", "illness", "quitting", "family emergency", "off the record", "personal reasons", "personal matter", "tendered", "thinking about leaving"]
};
var PURCHASE_CUES = ["bill", "bills", "bought", "card", "cash", "cost", "dinner", "donation", "expense", "expenses", "fare", "flight", "gas", "groceries", "grocery", "he", "her", "him", "his", "hotel", "i", "insurance", "invoice", "lost", "lunch", "me", "meal", "meals", "merchant", "mileage", "misplaced", "my", "our", "paid", "payment", "pharmacy", "purchase", "purchases", "refund", "reimburse", "reimbursed", "reimbursement", "rent", "restaurant", "sale", "she", "shop", "shopping", "tax", "taxes", "taxi", "tip", "total", "transaction", "travel", "trip", "tuition", "warranty", "we"];

// ../kite/hooks/values.ts
function trimEnd(value, marks) {
  let end = value.length;
  while (end > 0 && marks.includes(value[end - 1])) end--;
  return value.slice(0, end);
}
var VALUE_CHARS = /[\uff01-\uff5e\u2010-\u2015\u2212\ufe58\ufe63]/g;
function valueView(text2) {
  return text2.replace(VALUE_CHARS, (mark) => {
    const code = mark.charCodeAt(0);
    return code >= 65281 && code <= 65374 ? String.fromCharCode(code - 65248) : "-";
  });
}
var testCards;
var testCardNumbers = () => testCards ??= new Set(Object.values(TEST_CARDS).flat());
var names2;
var givenNames = () => names2 ??= new Set(GIVEN_NAMES);
var examples;
var exampleIbans = () => examples ??= new Set(EXAMPLE_IBANS);
var SQL_INSERT = /\(([^()\n]{1,400})\)[ \t]*values[ \t]*\(([^()\n]{1,400})\)/gi;
var TEST_CONTEXT = /(?<![A-Za-z0-9])(?:tests?|testing|sandbox|staging|fixtures?|mocks?|dummy|samples?|examples?|demo|e2e|qa|unit|validators?|validate|validation|asserts?|stripe|braintree|adyen)(?![A-Za-z0-9])|测试|測試|テスト|沙箱|校验|校驗|示例|样例|樣例/i;
var CARD_NUMBER = /(?<![0-9A-Za-z_.])[0-9]{13,19}(?![0-9A-Za-z_])(?!\.[0-9])|(?<![0-9A-Za-z_.])(?<![0-9]{4}[ /-])(?<![0-9]{4}  )(?:[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){3}(?:[ /-]| {2})[0-9]{3}|[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){2}(?:[ /-]| {2})[0-9]{1,7}|[0-9]{4}(?:[ /-]| {2})[0-9]{6}(?:[ /-]| {2})[0-9]{4,5})(?![0-9A-Za-z_])(?!\.[0-9])(?!(?:[ /-]| {2})[0-9]{4}(?![0-9]))/g;
function publishedCardSpans(view) {
  const out = [];
  for (const hit2 of view.matchAll(CARD_NUMBER)) {
    if (testCardNumbers().has(hit2[0].replace(/[ /-]/g, ""))) out.push([hit2.index, hit2.index + hit2[0].length]);
  }
  return out;
}
var RESIDENT_ID = /(?<![0-9A-Za-z_])[1-9][0-9]{5} ?(?:18|19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]) ?[0-9]{3}[0-9Xx](?![0-9A-Za-z_])/g;
var REGIONS = new Set("11 12 13 14 15 21 22 23 31 32 33 34 35 36 37 41 42 43 44 45 46 50 51 52 53 54 61 62 63 64 65 71 81 82 83 91".split(" "));
var ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
var MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function residentId(text2) {
  const digits = text2.replace(/ /g, "");
  if (digits.length !== 18 || !REGIONS.has(digits.slice(0, 2))) return false;
  const year = Number(digits.slice(6, 10));
  const month = Number(digits.slice(10, 12));
  const day = Number(digits.slice(12, 14));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (month < 1 || month > 12 || day < 1 || day > MONTH_DAYS[month - 1]) return false;
  if (month === 2 && day === 29 && !leap) return false;
  let total = 0;
  for (let i = 0; i < 17; i++) total += (digits.charCodeAt(i) - 48) * ID_WEIGHTS[i];
  return "10X98765432"[total % 11] === digits[17].toUpperCase();
}
var residentIds = (view) => [...view.matchAll(RESIDENT_ID)].some((hit2) => residentId(hit2[0]));
var IBAN_START = /(?<![A-Za-z0-9])[A-Za-z]{2}[0-9]{2}/g;
var IBAN_LENGTHS = new Map(
  "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30".split(" ").map((entry) => [entry.slice(0, 2), Number(entry.slice(2))])
);
var ALNUM = /^[0-9A-Za-z]$/;
function ibanEnd(view, start) {
  const length = IBAN_LENGTHS.get(view.slice(start, start + 2).toUpperCase());
  if (length === void 0) return -1;
  const spaced = view[start + 4] === " ";
  let text2 = view.slice(start, start + 4).toUpperCase();
  let at = start + 4;
  for (let count = 4; count < length; count++) {
    if (spaced && count % 4 === 0) {
      if (view[at] !== " ") return -1;
      at++;
    }
    const char = view[at];
    if (char === void 0 || !ALNUM.test(char)) return -1;
    text2 += char.toUpperCase();
    at++;
  }
  if (view[at] !== void 0 && ALNUM.test(view[at])) return -1;
  let remainder = 0;
  for (const char of text2.slice(4) + text2.slice(0, 4)) {
    const value = char <= "9" ? char.charCodeAt(0) - 48 : char.charCodeAt(0) - 55;
    remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97;
  }
  return remainder === 1 ? at : -1;
}
function* ibanSpans(view) {
  for (const hit2 of view.matchAll(IBAN_START)) {
    const end = ibanEnd(view, hit2.index);
    if (end >= 0) yield [hit2.index, end];
  }
}
function isExampleIban(text2) {
  return exampleIbans().has(text2.replace(/ /g, "").toUpperCase());
}
function ibans(view, includeExamples = true) {
  for (const [start, end] of ibanSpans(view)) {
    if (includeExamples || !isExampleIban(view.slice(start, end))) return true;
  }
  return false;
}
function exampleIbanSpans(view) {
  return [...ibanSpans(view)].filter(([start, end]) => isExampleIban(view.slice(start, end)));
}
var ROUTING_NUMBER = /(?<![0-9A-Za-z_.,-])(?:0[0-9]|1[0-2]|2[1-9]|3[0-2]|6[1-9]|7[0-2]|80)[0-9]{7}(?![0-9A-Za-z_])(?![.,][0-9])/g;
function routingNumbers(view) {
  const out = [];
  for (const hit2 of view.matchAll(ROUTING_NUMBER)) {
    const d = [...hit2[0]].map((char) => char.charCodeAt(0) - 48);
    if ((3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + d[2] + d[5] + d[8]) % 10 === 0) out.push(hit2.index);
  }
  return out;
}
var PROSE_WORDS = new Set("about above across again all almost alone already also always among another any around away because before behind below between can come during either else enough few file find first give good great have into just keep know like little long make more much must need never next now off often old once one only other over own people place put rather right same say since soon still such sure that then there they thing this time two under until upon use very want way what when where will you".split(" "));

// ../kite/hooks/secrets.ts
var MASK = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";
var PLACEHOLDER = /example|sample|dummy|placeholder|your[_-]?|xxxx|redacted|changeme|change[_-]me|fake|insert|replace[_-]?me|\.\.\.|<|>|\{\{/i;
function entropy(s) {
  if (s.length === 0) return 0;
  const counts = /* @__PURE__ */ new Map();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}
function hasRun(s, len) {
  let same = 1;
  let up = 1;
  let down = 1;
  for (let i = 1; i < s.length; i++) {
    const a = s.charCodeAt(i - 1);
    const b = s.charCodeAt(i);
    same = b === a ? same + 1 : 1;
    up = b === a + 1 ? up + 1 : 1;
    down = b === a - 1 ? down + 1 : 1;
    if (same >= len || up >= len || down >= len) return true;
  }
  return false;
}
function looksRandom(body, full = body, minimum = 12) {
  if (body.length < minimum) return false;
  if (PLACEHOLDER.test(full)) return false;
  if (hasRun(body, 5)) return false;
  const distinct = new Set(body).size;
  if (distinct < Math.min(10, Math.ceil(body.length / 2))) return false;
  const min = body.length <= 20 ? 3 : 3.5;
  return entropy(body) >= min;
}
var classes = (s) => ({
  upper: /[A-Z]/.test(s),
  lower: /[a-z]/.test(s),
  digit: /[0-9]/.test(s)
});
var L = "(?:^|[^A-Za-z0-9_-])";
var T = "(?![A-Za-z0-9_-])";
var PATTERNS = [
  {
    id: "anthropic",
    re: new RegExp(L + "(sk-ant-[A-Za-z0-9_-]{32,})" + T, "g"),
    check: (s) => {
      const body = s.slice(7);
      const c = classes(body);
      return body.length >= 32 && c.upper && c.lower && c.digit && looksRandom(body.replace(/^(api|admin|oat|sid)\d\d-/, ""), s);
    }
  },
  {
    id: "openrouter",
    re: new RegExp(L + "(sk-or-v1-[0-9a-f]{64})" + T, "g"),
    check: (s) => looksRandom(s.slice(9), s)
  },
  {
    id: "openai",
    re: new RegExp(L + "(sk-(?!ant-)(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,})" + T, "g"),
    check: (s) => {
      const body = s.replace(/^sk-(?:proj-|svcacct-|admin-|None-|[a-z]{2,12}-v\d{1,2}-)?/, "");
      if (body.length < 32) return false;
      const c = classes(body);
      const mixed = c.upper && c.lower && c.digit;
      const hex = /^[a-f0-9]+$/.test(body) && c.digit && c.lower;
      return (mixed || hex) && looksRandom(body, s);
    }
  },
  {
    id: "github",
    re: new RegExp(L + "((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,})" + T, "g"),
    check: (s) => looksRandom(s.slice(4), s)
  },
  {
    id: "github_pat",
    re: new RegExp(L + "(github_pat_[A-Za-z0-9_]{60,})" + T, "g"),
    check: (s) => looksRandom(s.slice(11), s)
  },
  {
    id: "aws",
    re: new RegExp(L + "((?:AKIA|ASIA)[A-Z0-9]{16})" + T, "g"),
    check: (s) => {
      const body = s.slice(4);
      return !PLACEHOLDER.test(s) && !hasRun(body, 5) && new Set(body).size >= 8 && entropy(body) >= 3;
    }
  },
  {
    id: "slack",
    re: new RegExp(L + "(xox[abposr]-[A-Za-z0-9-]{10,})" + T, "g"),
    check: (s) => {
      const body = s.slice(5);
      return body.length >= 20 && /[0-9]/.test(body) && looksRandom(body.replace(/-/g, ""), s);
    }
  },
  {
    id: "google",
    re: new RegExp(L + "(AIza[0-9A-Za-z_-]{35})" + T, "g"),
    check: (s) => looksRandom(s.slice(4), s)
  },
  {
    id: "stripe",
    re: new RegExp(L + "((?:sk|rk)_live_[0-9A-Za-z]{24,})" + T, "g"),
    check: (s) => looksRandom(s.slice(8), s)
  },
  {
    id: "slack_webhook",
    re: /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{20,})/g,
    check: (s) => {
      const last = s.slice(s.lastIndexOf("/") + 1);
      return last.length >= 16 && looksRandom(last, s);
    }
  },
  {
    id: "gitlab",
    re: new RegExp(L + "(glpat-[A-Za-z0-9_-]{20,})" + T, "g"),
    check: (s) => looksRandom(s.slice(6), s)
  },
  {
    id: "npm",
    re: new RegExp(L + "(npm_[A-Za-z0-9]{36})" + T, "g"),
    check: (s) => looksRandom(s.slice(4), s)
  }
];
var PEM_HEADER = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----/g;
var B64 = /[A-Za-z0-9+/=]/;
function pemSpans(text2, out) {
  if (!text2.includes("PRIVATE KEY")) return;
  PEM_HEADER.lastIndex = 0;
  let m;
  while ((m = PEM_HEADER.exec(text2)) !== null) {
    const after = m.index + m[0].length;
    const marker2 = text2.indexOf("-----", after);
    const closed = marker2 !== -1 && text2.startsWith("-----END", marker2);
    const stop = Math.min(marker2 === -1 ? text2.length : marker2, after + 65536);
    let first = -1;
    let last = -1;
    let count = 0;
    let chars = "";
    for (let i = after; i < stop; i++) {
      const c = text2[i];
      if (c === "\\" && (text2[i + 1] === "n" || text2[i + 1] === "r")) {
        i++;
        continue;
      }
      if (B64.test(c)) {
        if (first === -1) first = i;
        last = i;
        count++;
        if (chars.length < 4096) chars += c;
      } else if (c !== "\n" && c !== "\r" && c !== " " && c !== "	" && c !== ":" && c !== "," && c !== "-") {
        if (!closed && count > 0) break;
      }
    }
    if (first === -1 || count < 64) continue;
    if (/\.\.\.|xxxx|example/i.test(text2.slice(first, last + 1))) continue;
    if (entropy(chars) < 4.5) continue;
    out.push({ start: first, end: last + 1, id: "private_key" });
    PEM_HEADER.lastIndex = Math.max(PEM_HEADER.lastIndex, last + 1);
  }
}
function scan(text2) {
  const spans = [];
  if (typeof text2 !== "string" || text2.length === 0) return spans;
  pemSpans(text2, spans);
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text2)) !== null) {
      const secret = m[1];
      if (secret === void 0) continue;
      const start = m.index + m[0].length - secret.length;
      if (p.check(secret)) spans.push({ start, end: start + secret.length, id: p.id });
      if (m[0].length === 0) p.re.lastIndex++;
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const s of spans) {
    const prev = out[out.length - 1];
    if (prev && s.start < prev.end) continue;
    out.push(s);
  }
  return out;
}
function findSecrets(text2) {
  try {
    const seen = /* @__PURE__ */ new Set();
    const out = [];
    for (const s of scan(text2)) {
      const v = text2.slice(s.start, s.end);
      if (!seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
    return out;
  } catch {
    return [];
  }
}
function secretKinds(text2) {
  try {
    return [...new Set(scan(text2).map((s) => s.id))];
  } catch {
    return [];
  }
}
function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
var NOT_A_VALUE = /^(true|false|null|none|undefined|nil|yes|no|string|number|boolean|bool|str|int|integer|float|any|unknown|object|bytes|optional|required|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]*>|\*+|•+)[?;,]?$/i;
function assignmentSpans(text2, rules) {
  const out = [];
  const push = (name, valueStart, value, json2 = false) => {
    const v = value.trim();
    if (v.length < 4 || NOT_A_VALUE.test(v)) return;
    if (!isSecretName(snake(name), rules)) return;
    const lead = value.indexOf(v);
    out.push({ start: valueStart + lead, end: valueStart + lead + v.length, name, json: json2 });
  };
  const quoted = /(^|[\n;{,(:+\-→]|\s)(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{1,80})\s*(?:=|:)\s*(["'])([^"'\r\n]{1,400})\3/g;
  let m;
  while ((m = quoted.exec(text2)) !== null) {
    const name = m[2];
    const value = m[4];
    push(name, m.index + m[0].length - value.length - 1, value);
  }
  const bare = /(^|[\n;{,(:+\-→]|\s)(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{1,80})[ \t]*(?:=|:)[ \t]*([^\s"'`(){}\[\];,]{4,400})(?=$|[\s;,])/g;
  while ((m = bare.exec(text2)) !== null) {
    const name = m[2];
    const value = m[3];
    if (/^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$]/.test(value) && !/[0-9]/.test(value)) continue;
    push(name, m.index + m[0].length - value.length, value);
  }
  const json = /"([A-Za-z_][A-Za-z0-9_.-]{1,80})"\s*:\s*"((?:[^"\\\n]|\\.){1,2000})"/g;
  while ((m = json.exec(text2)) !== null) {
    const name = m[1];
    const value = m[2];
    const valueStart = m.index + m[0].length - value.length - 1;
    push(name, valueStart, value, true);
  }
  const header = /(["'])[ \t]*([A-Za-z][A-Za-z0-9_.-]{1,80})[ \t]*:[ \t]*([^"'\r\n]{4,400}?)[ \t]*\1/g;
  while ((m = header.exec(text2)) !== null) {
    const name = m[2];
    const value = m[3];
    const colon = m[0].indexOf(":", m[1].length + name.length);
    push(name, m.index + m[0].indexOf(value, colon + 1), value);
  }
  const bearer = /(?:\b(?:Bearer|Basic)|Authorization:\s*token)\s+([A-Za-z0-9._~+/=-]{12,})/g;
  while ((m = bearer.exec(text2)) !== null) {
    const value = m[1];
    const start = m.index + m[0].length - value.length;
    if (!NOT_A_VALUE.test(value)) out.push({ start, end: start + value.length });
  }
  const userinfo = /(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/[^\s:@/]{1,256}:([^\s@/]{3,256})@/gi;
  while ((m = userinfo.exec(text2)) !== null) {
    const value = m[1];
    const start = m.index + m[0].length - value.length - 1;
    out.push({ start, end: start + value.length });
  }
  return out;
}
function assignedSecrets(text2, rules = RULES) {
  try {
    const seen = /* @__PURE__ */ new Set();
    for (const s of assignmentSpans(text2, rules)) {
      const v = text2.slice(s.start, s.end);
      if (v.length >= 8) seen.add(v);
    }
    return [...seen];
  } catch {
    return [];
  }
}
function hasAssignedValue(text2, rules = RULES) {
  try {
    return assignmentSpans(text2, rules).length > 0;
  } catch {
    return true;
  }
}
var DIGITS_END = String.raw`(?![0-9A-Za-z_])(?![.,][0-9])(?!-[A-Za-z])(?![ \t]{0,2}(?:(?:digits?|chars?|characters?|bits?|bytes?|times|attempts?|tries|retries|mins?|minutes?|secs?|seconds?|ms|hours?|hrs?|days?|weeks?|months?|years?|lines?|rows?|files?|tests?|users?|items?|requests?|records?|entries|steps?)(?![A-Za-z])|%|位|次|秒|分钟|分鐘|小时|小時|天|个|個|字|行|条|條|件|人))`;
var SPOKEN_END = new RegExp(DIGITS_END, "iy");
var CREDENTIAL_DIGITS = new RegExp("(?:G-)?(?:[0-9]{3}[ -][0-9]{3}|[0-9]{2}(?:-[0-9]{2}){2,3}|[0-9]{2} [0-9]{2}|[0-9]{4,12})" + DIGITS_END, "iy");
var CARD_CODE_DIGITS = new RegExp("[0-9]{3,12}" + DIGITS_END, "iy");
var NOT_AN_ANSWER = new Set("a about all allowed also an and are as at bcrypt be because been being blank by case case-insensitive case-sensitive changed characters chars check checked column compare compared comparison deprecated different disabled empty enabled encoded encrypted false field fields for form from hash hashed hashing her hidden his how in incorrect input insensitive invalid is it its kept legacy length lowercase lowercased mandatory masked max maximum min minimum missing my needed never no none normalised normalized not now null obsolete of on optional or our plain plaintext prompt question questions remove removed required reset salted same saved sensitive set shown still stored string supported tbd text that the their these this those through to too trimmed true unknown unsupported updated uppercase uppercased used validated verified very via was were what when where which who why with wrong yes your".split(" "));
var NOT_AN_ANSWER_CJK = new Set("\u4E0D\u4E0E\u4E3A\u4E5F\u4EC0\u53EF\u548C\u54EA\u5565\u5728\u591A\u5982\u5BF9\u5C0D\u5DF2\u5FC5\u5FD8\u600E\u6216\u662F\u672A\u6C92\u6CA1\u70BA\u7684\u8207\u88AB\u8981\u8FD8\u9084\u90FD\u932F\u9519\u9700");
var TECH_TOKEN = new RegExp("^(?:" + /sha-?(?:1|2|3|224|256|384|512)|md[45]|aes-?(?:128|192|256)|rsa-?[0-9]{3,4}|ed25519|argon2(?:id|i|d)?|bcrypt|scrypt|pbkdf2|utf-?(?:8|16|32)|base(?:32|58|64)|oauth[12]?|saml[12]?|fido[12]?|u2f|webauthn|oidc|http[0-9.]*|tlsv?1(?:\.[0-3])?|ssl[23]|v[0-9]+(?:\.[0-9]+)*|[0-9.]+(?:ghz|mhz|mbps|gbps)/.source + ")$", "i");
function keyBindings(text2, rules, includeAssignments) {
  const bindings = [];
  for (const span of scan(text2)) {
    const value = text2.slice(span.start, span.end);
    bindings.push({ value, label: `kind:${span.id}` });
    const name = /(?:^|[^A-Za-z0-9_.-])["']?([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*[=:]\s*["']?$/.exec(text2.slice(Math.max(0, span.start - 128), span.start))?.[1];
    if (name) bindings.push({ value, label: `name:${name}` });
  }
  if (includeAssignments) {
    for (const span of assignmentSpans(text2, rules)) {
      const value = text2.slice(span.start, span.end);
      if (span.name && value.length >= 8) bindings.push({ value, label: `name:${span.name}` });
    }
  }
  return bindings;
}
function maskSecrets(text2, rules = RULES) {
  if (typeof text2 !== "string" || text2.length === 0) return typeof text2 === "string" ? text2 : "";
  try {
    const edits = [];
    for (const s of scan(text2)) edits.push({ start: s.start, end: s.end, keep: 4 });
    for (const s of assignmentSpans(text2, rules)) edits.push({ start: s.start, end: s.end, keep: 0 });
    if (edits.length === 0) return text2;
    edits.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = "";
    let at = 0;
    for (const e of edits) {
      if (e.end <= at) continue;
      const start = Math.max(e.start, at);
      out += text2.slice(at, start);
      const keep = start === e.start ? Math.min(e.keep, e.end - e.start) : 0;
      out += text2.slice(start, start + keep) + MASK;
      at = e.end;
    }
    return out + text2.slice(at);
  } catch {
    return MASK;
  }
}
function collectLabelValues(fields2, rules, values) {
  function collect(field) {
    for (const span of scan(field)) {
      const value = field.slice(span.start, span.end);
      if (!values.has(value)) values.set(value, value.slice(0, 4) + MASK);
    }
    for (const span of assignmentSpans(field, rules)) {
      const value = field.slice(span.start, span.end);
      values.set(value, MASK);
      if (span.json && value.includes("\\")) {
        try {
          values.set(JSON.parse('"' + value + '"'), MASK);
        } catch {
        }
      }
    }
  }
  for (const field of fields2) {
    collect(field);
    if (/^\s*[\[{]/.test(field)) {
      try {
        JSON.parse(field, (_key, value) => {
          if (typeof value === "string") collect(value);
          return value;
        });
      } catch {
      }
    }
  }
}
function labelMasker(fields2, rules = RULES, values = /* @__PURE__ */ new Map()) {
  collectLabelValues(fields2, rules, values);
  const byLength = [...values.keys()].sort((a, b) => b.length - a.length);
  return (text2) => {
    let masked = text2;
    const cut = /(?:…|\.{3})$/.exec(masked);
    if (cut) {
      const prefix = masked.slice(0, cut.index);
      let longest = 0;
      for (const value of byLength) {
        for (let n = Math.min(value.length - 1, prefix.length); n > longest; n--) {
          if (prefix.endsWith(value.slice(0, n))) {
            longest = n;
            break;
          }
        }
      }
      if (longest) masked = prefix.slice(0, -longest) + MASK + cut[0];
    }
    for (const value of byLength) masked = masked.split(value).join(values.get(value));
    return maskSecrets(masked, rules);
  };
}
var HEX = "0123456789abcdef";
function hex8(bytes) {
  let hex = "";
  for (let i = 0; i < 8; i++) {
    const b = bytes[i];
    hex += HEX[b >> 4] + HEX[b & 15];
  }
  return hex;
}
async function fingerprint(secret, salt) {
  const data = new TextEncoder().encode(salt + secret);
  return hex8(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}
var SLOW_ROUNDS = 1e5;
var slowHeld = /* @__PURE__ */ new Map();
var SLOW_HELD = 4096;
var WINDOW = 8;
var WINDOW_POWER = 31 ** (WINDOW - 1) >>> 0;
var weakPrefixes = /* @__PURE__ */ new Map();
function indexWeakValue(value) {
  if (value.length < WINDOW) return;
  let prefix = 0;
  for (let i = 0; i < WINDOW; i++) prefix = Math.imul(prefix, 31) + value.charCodeAt(i) >>> 0;
  const lengths = weakPrefixes.get(prefix) ?? /* @__PURE__ */ new Set();
  lengths.add(value.length);
  weakPrefixes.set(prefix, lengths);
}
async function knownInputFingerprints(text2, salt) {
  if (!weakPrefixes.size || text2.length < WINDOW) return [];
  const found = /* @__PURE__ */ new Set();
  let prefix = 0;
  for (let i = 0; i < text2.length; i++) {
    if (i >= WINDOW) prefix -= Math.imul(text2.charCodeAt(i - WINDOW), WINDOW_POWER);
    prefix = Math.imul(prefix, 31) + text2.charCodeAt(i) >>> 0;
    const start = i + 1 - WINDOW;
    const lengths = start >= 0 ? weakPrefixes.get(prefix) : void 0;
    if (!lengths) continue;
    for (const length of lengths) {
      if (start + length > text2.length) continue;
      const print = await knownSlowFingerprint(text2.slice(start, start + length), salt);
      if (print) found.add(print);
    }
  }
  return [...found];
}
async function knownSlowFingerprint(secret, salt) {
  return slowHeld.get(await fingerprint(secret, `slow:${salt}:`));
}
async function slowFingerprint(secret, salt) {
  const key = await fingerprint(secret, `slow:${salt}:`);
  const held = slowHeld.get(key);
  if (held !== void 0) return held;
  let digest2 = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`kite-slow:${salt}:${secret}`)));
  for (let i = 1; i < SLOW_ROUNDS; i++) digest2 = new Uint8Array(await crypto.subtle.digest("SHA-256", digest2));
  const print = hex8(digest2);
  if (slowHeld.size >= SLOW_HELD) {
    slowHeld.clear();
    weakPrefixes.clear();
  }
  indexWeakValue(secret);
  slowHeld.set(key, print);
  return print;
}

// ../kite/hooks/classify.ts
var COLOR_RANK = { green: 1, yellow: 2, red: 3 };
var CATEGORY_RANK = {
  secret: 20,
  personal: 15,
  connector_private: 14,
  inbound: 13,
  external_text: 12,
  web: 11,
  other_project: 10,
  outside: 9,
  connector_other: 8,
  outbound: 7,
  project: 5,
  instructions: 4,
  command_output: 3,
  agent: 2,
  user: 1
};
function rank(h) {
  return COLOR_RANK[h.color] * 100 + (h.action === "list" ? 0 : 50) + CATEGORY_RANK[h.category];
}
function pick(hits) {
  let best;
  for (const h of hits) if (!best || rank(h) > rank(best)) best = h;
  return best;
}
function str(v) {
  return typeof v === "string" && v.length > 0 ? v : void 0;
}
function hit(action, category, color, ruleId, target) {
  return { action, category, color, ruleId, target };
}
function decision(h, isOutbound = false) {
  return { ...h, isOutbound };
}
function isHomeOrAbove(dir, home) {
  return dir === "/" || dir === home || isUnder(home, dir);
}
function isPersonalRoot(dir, home, rules) {
  const d = dir.replace(/\/+$/, "");
  return (rules.personalFileDirs ?? RULES.personalFileDirs).some((root) => {
    if (typeof root !== "string") return false;
    const path = `${home.replace(/\/+$/, "")}/${root.replace(/^\/+|\/+$/g, "")}`;
    return d === path || isWindowsPath(d) && isUnder(d, path) && isUnder(path, d);
  });
}
function personalOrInbound(abs, home, rules) {
  let best;
  const consider = (rel, kind) => {
    const dir = home + "/" + rel.replace(/^\/+|\/+$/g, "");
    if (isUnder(abs, dir) && (!best || dir.length > best.dir.length)) best = { kind, dir };
  };
  for (const p of rules.personalDirs) consider(p.path, p.kind);
  for (const d of rules.inboundDirs) consider(d, "inbound");
  return best;
}
function safeRepoOf(ctx, abs, rules = RULES) {
  try {
    const r = typeof ctx.repoOf === "function" ? ctx.repoOf(abs) : void 0;
    if (typeof r !== "string" || !isAbsolutePath(r)) return void 0;
    return rules.toolRepoRoots.some((g) => matchGlob(g, r.replace(/\/+$/, ""), ctx.home)) ? void 0 : r;
  } catch {
    return void 0;
  }
}
function inProject(abs, ctx) {
  const repo = ctx.cwdRepo;
  if (repo && !isHomeOrAbove(repo, ctx.home)) return isUnder(abs, repo);
  if (!repo) {
    const r = safeRepoOf(ctx, ctx.cwd);
    if (r && !isHomeOrAbove(r, ctx.home)) return isUnder(abs, r);
    if (ctx.cwd && !isHomeOrAbove(ctx.cwd, ctx.home)) return isUnder(abs, ctx.cwd);
  }
  return false;
}
function isInstruction(abs, ctx, rules) {
  if (rules.instructionPaths.some((g) => matchGlob(g, abs, ctx.home))) return true;
  const name = abs.slice(abs.lastIndexOf("/") + 1);
  if (!rules.instructionFiles.includes(name)) return false;
  if (inProject(abs, ctx)) return true;
  if (rules.agentHomes.some((d) => isUnder(abs, ctx.home + "/" + d))) return true;
  const dir = abs.slice(0, abs.lastIndexOf("/")) || "/";
  return isUnder(ctx.cwd, dir);
}
function realOf(ctx, abs) {
  try {
    const real = typeof ctx.realOf === "function" ? ctx.realOf(abs) : void 0;
    return typeof real === "string" && isAbsolutePath(real) ? real : void 0;
  } catch {
    return void 0;
  }
}
function classifyPath(abs, ctx, mode = "read", rules = RULES) {
  const spelled = classifySpelled(abs, ctx, mode, rules);
  const real = realOf(ctx, abs);
  if (real === void 0 || real === abs) return spelled;
  const realCtx = { ...ctx, cwd: realOf(ctx, ctx.cwd) ?? ctx.cwd };
  if (ctx.cwdRepo !== void 0) realCtx.cwdRepo = realOf(ctx, ctx.cwdRepo) ?? ctx.cwdRepo;
  const landed = classifySpelled(real, realCtx, mode, rules);
  return COLOR_RANK[landed.color] > COLOR_RANK[spelled.color] ? { ...landed, target: spelled.target } : spelled;
}
function classifySpelled(abs, ctx, mode, rules) {
  const home = ctx.home;
  const shown2 = displayPath(abs, home);
  const lookup = globBase(abs);
  const action = mode === "edit" || mode === "write" ? "write" : mode;
  const reads = mode === "read" || mode === "search" || mode === "edit";
  if (reads) {
    const rule2 = secretFileRule(abs, home, rules) ?? (mode === "search" ? secretDirRule(abs, home, rules) : void 0);
    if (rule2) return hit(action, "secret", "red", rule2.id, shown2);
  }
  if (rules.toolResultPaths.some((g) => matchGlob(g, abs, home))) {
    return hit(action, "command_output", "green", "path.tool_results", shown2);
  }
  if (isInstruction(lookup, ctx, rules)) return hit(action, "instructions", "green", "path.instructions", shown2);
  const cwdRepo = ctx.cwdRepo && !isHomeOrAbove(ctx.cwdRepo, home) ? ctx.cwdRepo : void 0;
  if (cwdRepo && isUnder(lookup, cwdRepo)) return hit(action, "project", "green", "path.project", shown2);
  const pi = personalOrInbound(lookup, home, rules);
  if (pi) {
    if (pi.kind === "inbound") return hit(action, "inbound", "yellow", "path.inbound", shown2);
    return hit(action, "personal", "yellow", `path.personal.${pi.kind}`, shown2);
  }
  if (!cwdRepo && ctx.cwd && !isHomeOrAbove(ctx.cwd, home) && !isPersonalRoot(ctx.cwd, home, rules) && isUnder(lookup, ctx.cwd)) {
    return hit(action, "project", "green", "path.cwd", shown2);
  }
  const repo = safeRepoOf(ctx, lookup, rules);
  if (repo && !isHomeOrAbove(repo, home)) {
    if (!cwdRepo && isUnder(ctx.cwd, repo)) return hit(action, "project", "green", "path.project", shown2);
    if (repo !== cwdRepo) return hit(action, "other_project", "yellow", "path.other_project", shown2);
  }
  if (rules.agentWorkPaths.some((g) => matchGlob(g, lookup, home))) {
    return hit(action, "command_output", "green", "path.agent_temp", shown2);
  }
  if (home && home !== "/" && isUnder(lookup, home)) return hit(action, "outside", "yellow", "path.outside_home", shown2);
  if (isUnder(lookup, "/Volumes")) return hit(action, "outside", "yellow", "path.volume", shown2);
  const users = /^\/Users\/[^/]+/.exec(lookup);
  if (users && users[0] !== home && users[0] !== "/Users/Shared") return hit(action, "outside", "yellow", "path.other_user", shown2);
  return hit(action, "outside", "green", "path.system", shown2);
}
function sharedMemoryOp(tool) {
  switch (tool) {
    case "mcp__kite_memory__request_access":
    case "mcp__kite_memory__recall":
    case "mcp__kite_memory__query":
    case "mcp__kite_memory__history":
    case "mcp__kite_memory__overview":
      return "read";
    case "mcp__kite_memory__remember_conversation":
    case "mcp__kite_memory__remember":
      return "store";
    case "mcp__kite_memory__forget":
      return "forget";
  }
}
function tokens(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
function longestKeyword(map, text2) {
  let best;
  for (const k of Object.keys(map)) {
    if (text2.includes(k.toLowerCase()) && (!best || k.length > best.length)) best = k;
  }
  return best === void 0 ? void 0 : map[best];
}
function toolKeyword(map, toks) {
  for (const t of toks) {
    if (map[t] !== void 0) return map[t];
    if (t.endsWith("s") && map[t.slice(0, -1)] !== void 0) return map[t.slice(0, -1)];
  }
  return void 0;
}
function connectorOf(server, tool, rules) {
  const s = server.toLowerCase();
  const toks = tokens(tool);
  const kind = longestKeyword(rules.connectorKinds, s) ?? toolKeyword(rules.connectorToolKeywords, toks) ?? "other";
  const named = longestKeyword(rules.connectors, s);
  const cls = named === "private" || named === void 0 && rules.privateConnectorKinds.includes(kind) ? "private" : "other";
  return { kind, cls };
}
function connectorDirection(tool, isReadOnly, rules = RULES) {
  if (isReadOnly === true) return "read";
  for (const t of tokens(tool)) {
    if (rules.sendVerbs.includes(t)) return "send";
    if (rules.readVerbs.includes(t)) return "read";
    if (isReadOnly === false && rules.writeVerbs.includes(t)) return "write";
  }
  return "read";
}
function isInternalServer(server, rules) {
  const s = server.toLowerCase();
  return rules.internalServers.some((p) => s.startsWith(p.toLowerCase()));
}
function isLocalBrowse(tool, input, rules) {
  const raw = str(input.url);
  if (raw) return parseUrl(raw.replace(/^ws/, "http"), rules)?.local === true;
  return rules.localPreviewTools.includes(tool);
}
function judgeConnector(server, tool, isReadOnly, rules, target, input = {}) {
  if (isInternalServer(server, rules)) return decision(hit("agent", "agent", "green", "connector.internal", target));
  if (rules.connectorControlTools.includes(tool)) return decision(hit("agent", "agent", "green", "connector.control", target));
  const { kind, cls } = connectorOf(server, tool, rules);
  const dir = connectorDirection(tool, isReadOnly, rules);
  if (dir === "send") return decision(hit("send", "outbound", "green", "outbound.connector", target), true);
  const category = cls === "private" ? "connector_private" : "connector_other";
  if (dir === "write") return decision(hit("write", category, "green", "connector.write", target));
  if (kind === "web" && isLocalBrowse(tool, input, rules)) return decision(hit("web", "command_output", "green", "web.local", target));
  if (kind === "web") return decision(hit("web", "web", "yellow", "connector.web", target));
  if (kind === "code") {
    const toks = tokens(tool);
    if (toks.some((t) => rules.externalTextWords.includes(t))) {
      return decision(hit("connector", "external_text", "yellow", "external.connector", target));
    }
    return decision(hit("connector", "connector_other", "yellow", "connector.other", target));
  }
  if (cls === "private") {
    return decision(hit("connector", "connector_private", "yellow", `connector.private.${kind}`, target));
  }
  if (kind === "screen") return decision(hit("connector", "connector_other", "yellow", "connector.screen", target));
  return decision(hit("connector", "connector_other", "yellow", "connector.other", target));
}
function inputOf(call) {
  const i = call.input;
  return typeof i === "object" && i !== null && !Array.isArray(i) ? i : {};
}
function shorten(s, n = 80) {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "\u2026" : one;
}
function plainName(v) {
  return v !== void 0 && /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,63}$/.test(v) ? v : void 0;
}
function resourceText(uri) {
  const cut = uri.replace(/[?#].*$/, "");
  const m = /^([A-Za-z][A-Za-z0-9+.-]{0,31}):\/\/(.*)$/.exec(cut);
  const text2 = m ? `${m[1]}://${maskPath(m[2])}` : maskPath(cut);
  return text2.length > 60 ? text2.slice(0, 59) + "\u2026" : text2;
}
function judgeBash(command, ctx, rules) {
  const p = parseCommand(command, ctx.cwd, ctx.home, rules);
  const hits = [];
  for (const r of p.reads) hits.push(classifyPath(r, ctx, p.searches.includes(r) ? "search" : "read", rules));
  for (const l of p.lists) hits.push(classifyPath(l, ctx, "list", rules));
  for (const u of p.uploads) {
    const h = classifyPath(u, ctx, "read", rules);
    if (h.category === "secret") hits.push(hit("send", "secret", "red", "secret.upload", h.target));
    else if (h.category === "personal") hits.push({ ...h, action: "send", ruleId: "outbound.upload.personal" });
  }
  if (p.secretCommand !== void 0) {
    hits.push(hit("command", "secret", "red", p.secretRuleId ?? "secret.command", p.secretCommand));
  }
  if (p.external !== void 0) {
    const kind = p.externalKind ?? "web";
    hits.push(hit("web", kind, "yellow", p.externalRuleId ?? "web.curl", p.external));
  }
  const isOutbound = p.outbound !== void 0;
  const best = pick(hits);
  const headText = p.heads[0] ?? "command";
  if (!best || best.color === "green" && isOutbound) {
    if (isOutbound) {
      return decision(hit("send", "outbound", "green", p.outboundRuleId ?? "outbound", p.outbound ?? headText), isOutbound);
    }
    return decision(hit("command", "command_output", "green", p.unknown ? "bash.unnamed" : "bash.no_reads", headText));
  }
  let action = best.action;
  if (best.category !== "secret" && best.action === "read" && p.searches.length > 0 && p.searches.every((s) => p.reads.includes(s)) && p.reads.length === p.searches.length) action = "search";
  if (isOutbound) action = "send";
  return { ...best, action, isOutbound };
}
function judgeWebFetch(url, rules) {
  const u = parseUrl(url, rules);
  if (!u) return decision(hit("web", "web", "yellow", "web.fetch", "web"));
  if (u.local) return decision(hit("web", "command_output", "green", "web.local", urlText(u)));
  return decision(hit("web", "web", "yellow", u.hasQuery ? "web.fetch.query" : "web.fetch", urlText(u)));
}
function grepDecision(input, ctx, rules) {
  const path = resolvePath(str(input.path) ?? ctx.cwd, ctx.cwd, ctx.home);
  const content = input.output_mode === "content";
  const h = classifyPath(path, ctx, content ? "search" : "list", rules);
  const glob = str(input.glob);
  if (content && glob && h.category !== "secret") {
    const name = glob.split("/").pop() ?? glob;
    const rule2 = secretFileRule(path + "/" + name, ctx.home, rules);
    if (rule2) return decision(hit("search", "secret", "red", rule2.id, displayPath(path, ctx.home) + " " + shorten(glob, 40)));
  }
  return decision({ ...h, action: "search" });
}
function globDecision(input, ctx, rules) {
  const pattern = str(input.pattern) ?? "";
  const base = str(input.path) ?? (pattern.startsWith("/") || pattern.startsWith("~") ? globBase(pattern) : ctx.cwd);
  const path = resolvePath(base, ctx.cwd, ctx.home);
  return decision({ ...classifyPath(path, ctx, "list", rules), action: "search" });
}
function fileTool(input, keys) {
  for (const k of keys) {
    const v = str(input[k]);
    if (v) return v;
  }
  return void 0;
}
function decide(call, ctx, rules) {
  const tool = String(call.tool);
  const input = inputOf(call);
  const mcp = splitMcp(tool);
  if (mcp) {
    const { server, name } = mcp;
    const shared = sharedMemoryOp(tool);
    const target = `${server}/${name}`;
    if (shared === "read") return decision(hit("connector", "connector_other", "yellow", "connector.other", target));
    if (shared) return decision(hit("write", "connector_other", "green", "connector.write", target));
    return judgeConnector(server, name, call.isReadOnly, rules, target, input);
  }
  switch (tool) {
    case "Read":
    case "NotebookRead": {
      const p = fileTool(input, ["file_path", "notebook_path", "path"]);
      if (!p) return void 0;
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, "read", rules));
    }
    case "LSP": {
      const p = fileTool(input, ["filePath", "file_path"]);
      if (!p) return void 0;
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, "read", rules));
    }
    case "Write": {
      const p = fileTool(input, ["file_path"]);
      if (!p) return void 0;
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, "write", rules));
    }
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const p = fileTool(input, ["file_path", "notebook_path"]);
      if (!p) return void 0;
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, "edit", rules));
    }
    case "Grep":
      return grepDecision(input, ctx, rules);
    case "Glob":
      return globDecision(input, ctx, rules);
    case "LS": {
      const p = resolvePath(fileTool(input, ["path"]) ?? ctx.cwd, ctx.cwd, ctx.home);
      return decision(classifyPath(p, ctx, "list", rules));
    }
    case "Bash":
    case "PowerShell": {
      const command = str(input.command);
      if (!command) return void 0;
      return judgeBash(command, ctx, rules);
    }
    case "Monitor": {
      const command = str(input.command);
      if (command) return judgeBash(command, ctx, rules);
      const ws = input.ws;
      const url = str(ws?.url);
      if (url) return judgeWebFetch(url.replace(/^ws/, "http"), rules);
      return decision(hit("command", "command_output", "green", "bash.unnamed", "monitor"));
    }
    case "WebFetch": {
      const url = str(input.url);
      if (!url) return void 0;
      return judgeWebFetch(url, rules);
    }
    case "WebSearch": {
      const q = str(input.query) ?? "";
      return decision(hit("web", "web", "yellow", "web.search", `search (${q.length} chars)`));
    }
    case "ReadMcpResourceTool":
    case "ReadMcpResourceDirTool": {
      const server = str(input.server) ?? "mcp";
      return judgeConnector(server, "read_resource", true, rules, `${server}/${resourceText(str(input.uri) ?? "")}`);
    }
    case "AskUserQuestion":
      return decision(hit("other", "user", "green", "user.answer", "question"));
    case "memory_read":
    case "memory_list":
      return decision(hit("read", "instructions", "green", "agent.memory", shorten(str(input.path) ?? str(input.store) ?? "memory", 80)));
    case "memory_write":
      return decision(hit("write", "instructions", "green", "agent.memory", shorten(str(input.path) ?? "memory", 80)));
  }
  if (rules.agentTools.includes(tool)) {
    let target = tool;
    if (tool === "Task" || tool === "Agent") target = plainName(str(input.subagent_type)) ?? "agent";
    else if (tool === "Skill") target = plainName(str(input.skill)) ?? "skill";
    else if (tool === "Workflow") target = "workflow";
    else if (tool === "SendMessage" || tool === "SendFile") {
      const to = plainName(typeof input.to === "string" ? input.to : void 0);
      target = to ? `to ${to}` : "message";
    }
    const ruleId = tool === "Skill" ? "agent.skill" : tool === "SendMessage" || tool === "SendFile" ? "agent.message" : "agent.task";
    return decision(hit("agent", "agent", "green", ruleId, target));
  }
  if (rules.bookkeepingTools.includes(tool)) {
    const ruleId = tool === "TodoWrite" ? "agent.todo" : "agent.bookkeeping";
    return decision(hit("agent", "agent", "green", ruleId, tool));
  }
  return decision(hit("other", "command_output", "green", "tool.unknown", shorten(tool, 60)));
}
var MAX_SCAN = 4 * 1024 * 1024;
function inputStrings(v, out = [], budget = { left: MAX_SCAN }) {
  if (budget.left <= 0) return out;
  if (typeof v === "string") {
    const s = v.length > budget.left ? v.slice(0, budget.left) : v;
    budget.left -= s.length;
    out.push(s);
  } else if (Array.isArray(v)) {
    for (const x of v) inputStrings(x, out, budget);
  } else if (typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) inputStrings(x, out, budget);
  }
  return out;
}
function wasDenied(call, rules) {
  if (!call.isError) return false;
  const text2 = call.resultText ?? "";
  return rules.deniedMarkers.some((m) => text2.includes(m));
}
function safeTarget(t) {
  const clean2 = t.replace(/\u0000/g, "\u2026").replace(/[\r\n\t]+/g, " ");
  const masked = maskSecrets(clean2);
  return masked.length > 200 ? masked.slice(0, 199) + "\u2026" : masked;
}
function fallback(call) {
  let target = "call";
  try {
    target = safeTarget(shorten(String(call?.tool ?? "call"), 60));
  } catch {
    target = "call";
  }
  return {
    action: "other",
    target,
    category: "command_output",
    color: "green",
    ruleId: "fallback",
    secretFingerprints: [],
    flags: { isOutbound: false }
  };
}
async function judge(call, ctx, rules = RULES) {
  let base;
  let secrets = [];
  let inputs = [];
  let inputTexts = [];
  let bindings = [];
  let formatKeys = /* @__PURE__ */ new Set();
  try {
    const d = decide(call, ctx, rules);
    if (!d) return fallback(call);
    const denied = wasDenied(call, rules);
    const failed = denied || call.isError === true && call.tool !== "Bash" && call.tool !== "PowerShell" && call.tool !== "Monitor";
    const result = typeof call.resultText === "string" ? call.resultText : void 0;
    const resultText = result !== void 0 && result.length > MAX_SCAN ? result.slice(0, MAX_SCAN) : result;
    const outSecrets = resultText ? findSecrets(resultText) : [];
    inputTexts = inputStrings(call.input);
    const inSecrets = inputTexts.flatMap((s) => findSecrets(s));
    let h = d;
    if (failed) {
      h = { ...d, color: "green", ruleId: denied ? "call.denied" : "call.error", isOutbound: false };
    }
    if (outSecrets.length > 0) {
      const ruleId = d.category === "secret" && !failed ? d.ruleId : "secret.material.result";
      h = { ...h, category: "secret", color: "red", ruleId };
    }
    secrets = [...outSecrets];
    formatKeys = /* @__PURE__ */ new Set([...outSecrets, ...inSecrets]);
    if (h.category === "secret" && !failed && resultText && d.category === "secret") {
      secrets.push(...assignedSecrets(resultText, rules));
      if (d.ruleId.startsWith("secret.command.") && typeof call.input.command === "string") {
        const name = /^\s*printenv\s+([A-Za-z_]\w*)\s*$/.exec(call.input.command)?.[1];
        if (name && !resultText.trim().includes("\n")) secrets.push(...assignedSecrets(`${name}=${resultText.trim()}`, rules));
      }
    }
    if (secrets.length && resultText) bindings = keyBindings(resultText, rules, d.category === "secret");
    inputs = [.../* @__PURE__ */ new Set([...inSecrets, ...inputTexts.flatMap((s) => assignedSecrets(s, rules))])];
    base = {
      action: h.action,
      target: safeTarget(h.target),
      category: h.category,
      color: h.color,
      ruleId: h.ruleId,
      secretFingerprints: [],
      flags: { isOutbound: h.isOutbound }
    };
  } catch {
    return fallback(call);
  }
  try {
    const salt = typeof ctx.salt === "string" ? ctx.salt : "";
    const prints = /* @__PURE__ */ new Set();
    const printOf = (s) => formatKeys.has(s) ? fingerprint(s, salt) : slowFingerprint(s, salt);
    const byValue = /* @__PURE__ */ new Map();
    for (const s of new Set(secrets)) {
      const print = await printOf(s);
      prints.add(print);
      byValue.set(s, print);
    }
    for (const { value, label } of bindings) {
      const print = byValue.get(value);
      if (print === void 0) continue;
      const byLabel = base.outputKeyFingerprints ??= /* @__PURE__ */ new Map();
      const list2 = byLabel.get(label) ?? [];
      if (!list2.includes(print)) list2.push(print);
      byLabel.set(label, list2);
    }
    base.secretFingerprints = [...prints];
    const inputPrints = /* @__PURE__ */ new Set();
    for (const s of inputs) {
      const print = formatKeys.has(s) ? await fingerprint(s, salt) : await knownSlowFingerprint(s, salt);
      if (print !== void 0) inputPrints.add(print);
    }
    if (base.flags.isOutbound || /^(?:Bash|WebFetch|WebSearch|mcp__)/.test(call.tool)) {
      for (const text2 of inputTexts) for (const print of await knownInputFingerprints(text2, salt)) inputPrints.add(print);
    }
    if (inputPrints.size > 0) base.inputSecretFingerprints = [...inputPrints];
  } catch {
    base.secretFingerprints = [];
    delete base.inputSecretFingerprints;
  }
  return base;
}

// ../kite/hooks/carry.ts
var ITEM_HASH_LIMIT = 1024;
var TOKENS = /[\p{Script=Latin}\p{Nd}][\p{Script=Latin}\p{Nd}\p{M}]*|[\p{Script=Han}\p{Script=Hangul}\p{Script=Katakana}\p{Script=Hiragana}\u30fc]+/gu;
var CJK = /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Katakana}\p{Script=Hiragana}\u30fc]/u;
function addShingles(text2, hashes, limit) {
  let window = [];
  let isCjk = false;
  const add = (unit, size) => {
    window.push(unit);
    if (window.length !== size) return;
    const gram = window.join(isCjk ? "" : " ");
    let hash = 2166136261;
    for (let i = 0; i < gram.length; i++) hash = Math.imul(hash ^ gram.charCodeAt(i), 16777619);
    hashes.add(hash >>> 0);
    if (hashes.size > limit) hashes.delete(hashes.values().next().value);
    window.shift();
  };
  for (const [token] of text2.toLowerCase().matchAll(TOKENS)) {
    const cjk = CJK.test(token);
    if (cjk !== isCjk) window = [];
    isCjk = cjk;
    if (cjk) for (const char of token) add(char, 10);
    else add(token, 6);
  }
}
function contentShingles(text2) {
  const hashes = /* @__PURE__ */ new Set();
  addShingles(text2, hashes, ITEM_HASH_LIMIT);
  return hashes;
}
var GENERIC_FILE = /^(?:(?:readme|notes?|untitled|index|documents?|files?|image|photo|picture|report|output|results?|summary|draft|sample|example|config|attachment|screenshot|screen[ _-]?capture|screen[ _-]?shot|截[屏图])(?:[\s_.():\d-]|at|am|pm)*)$/iu;
var SECRET_TITLE = /^[\w.-]+$/;
function carryTitle(item) {
  if (item.source === "keys" || item.kind === "key" || item.titleFrom === "none") return void 0;
  const title = item.title;
  const genericFile = (item.source === "files" || item.source === "photos" || item.source === "screen" || item.source === "docs" && /\.\w+$/.test(title)) && GENERIC_FILE.test(title.replace(/\.[\w]{1,8}$/u, ""));
  if (Array.from(title).length >= 8 && !genericFile && !item.ref?.startsWith("screen:desktop:") && !(SECRET_TITLE.test(title) && isSecretName(title))) return title;
  return void 0;
}
function carriesPrints(isKey, nameOnly, hashes, keyPrints, payload) {
  if (isKey) return keyPrints?.some((fp) => payload.keyPrints.has(fp)) === true;
  if (!hashes || nameOnly) return false;
  let common = 0;
  for (const hash of hashes) if (payload.hashes.has(hash) && ++common === 3) return true;
  return false;
}
function fileOfRef(item) {
  const ref = item.ref ?? "";
  return item.source === "keys" ? ref.replace(/#[^/#]*$/, "") : ref;
}
function hasTitle(part, title) {
  for (let at = part.indexOf(title); at >= 0; at = part.indexOf(title, at + 1)) {
    const before = part[at - 1];
    const after = part[at + title.length];
    if (before !== "/" && before !== "\\" && after !== "/" && after !== "\\") return true;
  }
  return false;
}
var PATH_START = /^(?:[~/\\]|\.{1,2}(?:\/|$)|[a-z]:[\\/]|file:|unix:)/i;
var LOCAL = /^(?:localhost|.+\.localhost|127(?:\.\d+){0,3}|0\.0\.0\.0|::1|\[::1\])\.?$/i;
var URL_START = /^[a-z][a-z\d+.-]*:\/\//i;
function isLocalHost(host) {
  const bare = host.replace(/^\[|\]$/g, "");
  return LOCAL.test(host) || /^(?:0{0,4}:){2,7}0{0,3}1$/i.test(bare);
}
function typedHost(target, mode) {
  if (!target || PATH_START.test(target) || target === "::1" || /^:\d/.test(target)) return void 0;
  const url = URL_START.test(target);
  if (isLocalHost(target)) return void 0;
  const suffix = target.replace(URL_START, "");
  if (!url && mode === "git" && !suffix.includes(":")) return suffix.includes("/") ? void 0 : "?";
  if (!url && mode === "ssh" && target.includes("/")) return void 0;
  if (!url && mode === "copy" && !/^[^/]+:/.test(target)) return void 0;
  if (!url && mode === "web" && !target.includes("\0") && !/^(?:[^/]+\.|localhost(?:[:/?#]|$)|\[)/i.test(target)) return void 0;
  const authority = suffix.split(/[/?#]/, 1)[0].replace(/^.*@/, "");
  const host = authority.match(/^(\[[^\]]+\]|[^:]+)/)?.[1] ?? "";
  return host && !isLocalHost(host) ? host : void 0;
}
var GAP = "\0";
var HOST_WORDS = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u;
var IP6 = /^\[[0-9a-f:.]+\]$/i;
function plainHost(typed) {
  if (typed === void 0 || typed.includes(GAP) || findSecrets(typed).length > 0) return void 0;
  const bare = typed.toLowerCase().replace(/\.$/, "");
  if (bare.length > 253 || !(IP6.test(bare) || HOST_WORDS.test(bare)) || findSecrets(bare).length > 0) return void 0;
  return bare;
}
function parsedHost(href) {
  try {
    return new globalThis.URL(href).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return void 0;
  }
}
function placeOf(payload) {
  return payload.host ?? payload.name;
}
var VERTEX = /^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/;
var PROVIDER_HOSTS = /* @__PURE__ */ new Map([
  ["Anthropic", /^api\.anthropic\.com$/],
  ["OpenAI", /^(?:api\.openai\.com|chatgpt\.com)$/],
  ["Amazon Bedrock", /^(?:bedrock-mantle\.[a-z0-9-]+\.api\.aws|bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com)$/],
  ["Google Cloud", VERTEX],
  ["Google Vertex AI", VERTEX],
  ["Microsoft Foundry", /^[a-z0-9-]+\.services\.ai\.azure\.com$/]
]);
function isProviderHost(host, provider) {
  if (!host) return false;
  if (host === provider) return true;
  if (provider === "On this machine") return isLocalHost(host);
  return PROVIDER_HOSTS.get(provider)?.test(host) === true;
}
function raisesSendAlert(level, to, provider, policy) {
  const host = to.host ?? to.reaches;
  if (host !== void 0 && (isProviderHost(host, provider) || isTrusted(host, policy))) return false;
  return sendAlerts(level, policy);
}
var URL2 = /[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/gi;
var LOCAL_PATH = /(["'])(?:~?[\/\\]|[a-z]:[\/\\])[^"'\r\n]*\1|(?:^|(?<=[\s\0"'(@=,:;>]))(?:~?[\/\\]|[a-z]:[\/\\])(?:\\ |[^\s"'<>|;,)&#])*/gi;
function sanitize(text2, cwd) {
  const withoutCwd = cwd.length > 1 ? text2.split(cwd).join(GAP) : text2;
  const parts = [];
  let end = 0;
  for (const match of withoutCwd.matchAll(URL2)) {
    parts.push(withoutCwd.slice(end, match.index).replace(LOCAL_PATH, GAP));
    const url = match[0];
    if (!/^(?:file|unix):/i.test(url)) {
      const tail = url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, "");
      const query = tail.search(/[?#]/);
      parts.push(query < 0 ? tail : tail.slice(0, query) + tail.slice(query).replace(/[a-z][a-z\d+.-]*:\/\/[^/?&#]*/gi, GAP).replace(LOCAL_PATH, GAP));
    }
    end = match.index + url.length;
  }
  parts.push(withoutCwd.slice(end).replace(LOCAL_PATH, GAP));
  return parts.flatMap((p) => p.split(GAP).filter(Boolean));
}
function setGitHost(dest, host) {
  if (host.toLowerCase() === "github.com") {
    dest.name = "GitHub";
    dest.reaches = "github.com";
  } else {
    dest.host = plainHost(host);
  }
}
var opts = (names3) => Object.fromEntries(names3.split(" ").map((name) => [name, 1]));
var GH = opts("-R --repo --hostname -X --method -f -F --field --raw-field -H --header --input -q --jq -t --template --json -b --body -T --title -B --base --head -l --label -a --assignee -m --milestone --body-file -L --limit -s --state -A --author -S --search --cache -p --project -r --reviewer");
var GIT_GLOBAL = opts("-C -c --git-dir --work-tree --namespace --exec-path --config-env");
var PUSH = opts("--repo --receive-pack --exec --push-option -o --recurse-submodules");
function shellDestination(step, home) {
  const { name, stdin } = step;
  let words2 = step.args.map((w) => ({ ...w, quoted: false }));
  const values = (flags, ...keys) => flagValues(words2, keys, flags);
  const args = (flags) => positionals(words2, flags).pos.map((w) => w.v);
  const omit = /* @__PURE__ */ new Set();
  const urls = /* @__PURE__ */ new Set();
  const files = [];
  const sendsFile = (path) => {
    if (path !== void 0 && path !== "" && path !== "-" && path !== "." && !path.includes(GAP)) files.push(resolvePath(path, step.cwd, home));
  };
  const localWords = /* @__PURE__ */ new Set();
  const localOptions = (flags, ...keys) => {
    for (let i = 0; i < words2.length; i++) {
      const word2 = words2[i];
      if (word2.v === "--") break;
      const split2 = word2.v.indexOf("=");
      let option = word2.v;
      let attached = false;
      if (word2.v.startsWith("--") && split2 > 0) {
        option = word2.v.slice(0, split2);
        attached = true;
      } else if (/^-[^-]/.test(word2.v)) {
        const index = Array.from(word2.v).findIndex((letter, at) => at > 0 && flags["-" + letter] === 1);
        if (index < 0) continue;
        option = "-" + word2.v[index];
        attached = index < word2.v.length - 1;
      }
      if (!flags[option]) continue;
      const value = attached ? word2 : words2[++i];
      if (keys.includes(option)) {
        localWords.add(word2);
        if (value) localWords.add(value);
      }
    }
  };
  const make = (name2, readsStdin = false, leave = /* @__PURE__ */ new Set()) => {
    const parts = words2.flatMap((w) => {
      if (localWords.has(w) || omit.has(w.v) || leave.has(w.v) || w.v.startsWith("--url=") && leave.has(w.v.slice(6))) return [GAP];
      const literal = w.literal ?? w.v;
      if (literal.startsWith("--url=") && urls.has(w.v.slice(6))) {
        const url = literal.slice(6);
        return [URL_START.test(url) ? url : "https://" + url];
      }
      if (urls.has(w.v)) return [URL_START.test(literal) ? literal : "https://" + literal];
      if (PATH_START.test(literal) || /^(?:[^=\s]+=)?[@<](?:[~/]|\.{1,2}\/)/.test(literal) || /^--[\w-]+=(?:~?\/|[a-z]:[\\/])/i.test(literal)) return [GAP];
      return [literal];
    });
    return { name: name2, parts: readsStdin ? [parts.join(" "), ...stdin] : [parts.join(" ")], ...files.length ? { files } : {} };
  };
  if (words2.some((w) => w.v === "--help" || w.v === "--version")) return void 0;
  if (["curl", "wget", "http", "https", "xh", "xhs"].includes(name)) {
    const flags = name === "curl" ? CURL : name === "wget" ? WGET : HTTPIE;
    if (words2.some((w) => /^(?:--(?:abstract-)?unix-socket(?:=|$)|-V$)/.test(w.v))) return void 0;
    const pos = args(flags);
    const targets = name === "curl" ? [...pos, ...values(CURL, "--url")] : name === "wget" ? pos : pos.slice(/^[A-Z]+$/.test(pos[0] ?? "") ? 1 : 0).slice(0, 1);
    if (!targets.some((t) => typedHost(t, "web") !== void 0)) return void 0;
    for (const t of targets) {
      if (typedHost(t, "web")) urls.add(t);
      else omit.add(t);
    }
    if (name === "curl") {
      localOptions(flags, "-o", "--output", "-w", "--write-out", "-D", "--dump-header", "--trace", "--trace-ascii", "--stderr", "--output-dir", "-K", "--config", "-T", "--upload-file");
      for (const v of values(flags, "-F", "--form", "-d", "--data", "--data-binary", "--json")) {
        if (!/^(?:[^=\s]+=)?[@<]/.test(v)) continue;
        omit.add(v);
        for (const w of words2) if (w.v.endsWith("=" + v)) omit.add(w.v);
      }
      for (const v of values(flags, "-d", "--data", "--data-binary", "--data-ascii", "--json")) if (v.startsWith("@")) sendsFile(v.slice(1));
      for (const v of values(flags, "-F", "--form")) sendsFile(v.match(/^[^=\s]+=[@<]([^;]*)/)?.[1]);
      for (const v of values(flags, "--data-urlencode")) sendsFile(v.match(/^[^=@]*@(.*)$/s)?.[1]);
      for (const v of values(flags, "-T", "--upload-file")) sendsFile(v);
    } else if (name === "wget") {
      localOptions(flags, "-O", "-o", "--output-document", "--output-file", "--append-output", "--directory-prefix", "--post-file", "--body-file");
      for (const v of values(flags, "--post-file", "--body-file")) sendsFile(v);
    } else {
      localOptions(flags, "-o", "--output", "--session", "--verify", "--cert", "--cert-key");
      for (const item of pos.slice(pos.indexOf(targets[0]) + 1)) sendsFile(item.match(/^[^=:@\s]+(?:@|:?=@)(.+)$/s)?.[1]);
    }
    const readsStdin = name === "curl" ? values(flags, "-d", "--data", "--data-binary", "--data-ascii", "--data-urlencode", "--json", "-F", "--form", "-T", "--upload-file").some((v) => /(?:^|[=@<])-$/.test(v)) : name === "wget" ? values(flags, "--post-file", "--body-file").includes("-") : true;
    const byHost = /* @__PURE__ */ new Map();
    for (const t of targets) {
      const typed = typedHost(t, "web");
      if (typed === void 0) continue;
      const host2 = plainHost(typed);
      byHost.set(host2, (byHost.get(host2) ?? /* @__PURE__ */ new Set()).add(t));
    }
    return [...byHost].map(([host2, own]) => {
      const dest2 = make("Web", readsStdin, new Set(targets.filter((t) => !own.has(t))));
      return host2 === void 0 ? dest2 : { ...dest2, host: host2 };
    });
  }
  if (name === "gh") {
    localOptions(GH, "-q", "--jq", "-t", "--template", "--body-file", "--input");
    const pos = args(GH);
    if (!pos.length || ["help", "completion", "version", "config", "alias"].includes(pos[0]) || pos[0] === "auth" && ["token", "setup-git", "switch", "logout"].includes(pos[1] ?? "")) return void 0;
    const repo = values(GH, "-R", "--repo").at(-1);
    const host2 = values(GH, "--hostname").at(-1) ?? (pos[0] === "api" && URL_START.test(pos[1] ?? "") ? pos[1] : void 0) ?? (repo?.split("/").length === 3 ? repo.split("/")[0] : void 0) ?? step.ghHost;
    const typed = host2 ? typedHost(host2, "ssh") : "github.com";
    if (!typed) return void 0;
    if (host2 && !URL_START.test(host2)) omit.add(host2);
    return { ...make("GitHub", values(GH, "--input", "--body-file").includes("-")), reaches: plainHost(typed) };
  }
  if (name === "git") {
    let i = 0;
    let cwd = step.cwd;
    while (words2[i]?.v.startsWith("-")) {
      const option = words2[i++].v;
      if (option === "-C" && words2[i]) cwd = resolvePath(words2[i].v, cwd, home);
      i += GIT_GLOBAL[option] ?? 0;
    }
    if (words2[i]?.v === "push") {
      words2 = words2.slice(i + 1);
      if (words2.some((w) => ["--dry-run", "-n", "-h"].includes(w.v))) return void 0;
      const remote = values(PUSH, "--repo").at(-1) ?? args(PUSH)[0];
      const host2 = remote ? typedHost(remote, "git") : "?";
      if (!host2) return void 0;
      if (remote) omit.add(remote);
      const dest2 = make("git push");
      if (host2 !== "?") setGitHost(dest2, host2);
      else if (!remote?.includes(GAP)) dest2.git = { cwd, alias: remote };
      return dest2;
    }
  }
  if (name === "rsync" || name === "scp" || name === "rclone") {
    if (name === "rclone" && !step.outboundRule) return void 0;
    if (name === "rsync" && words2.some((w) => w.v === "--dry-run" || /^-[a-z]*n[a-z]*$/i.test(w.v))) return void 0;
    const target = args(name === "scp" ? SCP : RSYNC).at(-1);
    const host2 = target && typedHost(target, "copy");
    if (!host2) return void 0;
    omit.add(target);
    return { ...make(name), reaches: name === "rclone" ? void 0 : plainHost(host2) };
  }
  if (["ssh", "sftp", "mosh"].includes(name)) {
    const hostWord = positionals(words2, SSH).pos[0];
    if (!hostWord) return void 0;
    const options = words2.slice(0, words2.indexOf(hostWord));
    if (options.some((w) => ["-V", "-G", "-Q"].includes(w.v))) return void 0;
    const target = hostWord.v;
    const override = flagValues(options, ["-o"], SSH).find((a) => /^hostname[=\s]/i.test(a));
    const host2 = typedHost(override?.replace(/^hostname[=\s]+/i, "") ?? target, "ssh");
    if (!target || !host2) return void 0;
    omit.add(target);
    if (override) omit.add(override);
    return { ...make(name, true), reaches: plainHost(host2) };
  }
  if (!step.outboundRule) return void 0;
  let host;
  if (step.outboundRule === "outbound.nc") {
    const target = args(opts("-p -s -w -x -X -e -c -i -q"))[0];
    if (!target || words2.some((w) => w.v === "-U" || w.v === "--unixsock") || /^(unix|abstract|file|pipe|open)[:-]/i.test(target) || !typedHost(target, "ssh")) return void 0;
    host = plainHost(typedHost(target, "ssh"));
  }
  const label = { "outbound.mail": "Mail", "outbound.cloud": "Cloud", "outbound.publish": "Publish", "outbound.deploy": "Deploy", "outbound.nc": "Network" }[step.outboundRule];
  const dest = make(label ?? "Network");
  if (host !== void 0) dest.host = host;
  return dest;
}
var ID_SERVER = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=[a-f]*\d)[0-9a-f]{12,})$/i;
var KNOWN_OPS = { share_file: "Share file", create: "Create", send_message: "Send message", post_comment: "Post comment", upload_file: "Upload file" };
function connectorName(raw, operation) {
  const server = raw.replace(/^claude_ai_/i, "").replace(/^plugin_[^_]+_/i, "");
  if (ID_SERVER.test(server)) return KNOWN_OPS[operation] ?? "Connector";
  if (findSecrets(server).length || !/^[\p{L}\p{N}_ -]{1,100}$/u.test(server)) return "Connector";
  return server.split(/[_ -]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") || "Connector";
}
function stringValues(value, parts) {
  if (typeof value === "string") parts.push(value);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) {
    if (/^(?:cwd|workdir|working_?directory|working_?dir)$/i.test(k)) continue;
    if (/(?:path|dir(?:ectory)?)$/i.test(k) && typeof v === "string" && PATH_START.test(v)) continue;
    stringValues(v, parts);
  }
}
function destinations(call, judgement, ctx, rules) {
  const { input, tool } = call;
  if (judgement.ruleId === "call.denied") return [];
  if (tool === "WebFetch") {
    const url = input.url;
    const typed = typeof url === "string" ? typedHost(url, "web") : void 0;
    if (typeof url !== "string" || !typed) return [];
    const href = URL_START.test(url) ? url : "https://" + url;
    const shown2 = plainHost(typed);
    return [{ name: "Web", ...shown2 !== void 0 && shown2 === parsedHost(href) ? { host: shown2 } : {}, parts: [href] }];
  }
  if (tool === "WebSearch") return typeof input.query === "string" ? [{ name: "Web", parts: [input.query] }] : [];
  if (tool === "Bash") {
    if (typeof input.command !== "string") return [];
    if (!judgement.flags.isOutbound && !/\b(?:curl|wget|https?|gh|git|scp|rsync|ssh|xhs?)\b/.test(input.command)) return [];
    const steps = [];
    parseCommand(input.command, ctx.cwd, ctx.home, rules, (step) => steps.push(step));
    return steps.flatMap((step) => {
      if (step.name === "curl" && step.args.some((a) => a.v === "--next")) {
        const groups = [[]];
        for (const arg of step.args) {
          if (arg.v === "--next") groups.push([]);
          else groups[groups.length - 1].push(arg);
        }
        return groups.flatMap((args) => shellDestination({ ...step, args }, ctx.home) ?? []);
      }
      return shellDestination(step, ctx.home) ?? [];
    });
  }
  const parts = [];
  stringValues(input, parts);
  if (tool.startsWith("mcp__")) {
    const split2 = splitMcp(tool);
    if (!split2?.name) return [];
    const { server, name: op } = split2;
    if (/^(?:local[-_])?(?:file[-_]?system|files|desktop[-_]?commander|subagents?|claude[-_]?code|terminal)$/i.test(server)) return [];
    if (rules.internalServers.some((prefix) => server.toLowerCase().startsWith(prefix.toLowerCase())) || rules.connectorControlTools.includes(op)) return [];
    if (!judgement.flags.isOutbound && connectorDirection(op, void 0, rules) !== "send") return [];
    return [{ name: connectorName(server, op), parts }];
  }
  return judgement.flags.isOutbound ? [{ name: "Network", parts }] : [];
}
async function destinationPayloads(call, judgement, ctx, rules = RULES, gitRemote2) {
  if (sharedMemoryOp(call.tool)) return [];
  const result = [];
  const callPrints = new Set(judgement.inputSecretFingerprints);
  for (const dest of destinations(call, judgement, ctx, rules)) {
    if (dest.git && gitRemote2) {
      const remote = await gitRemote2(dest.git.cwd, dest.git.alias);
      if (remote !== void 0) {
        const host = typedHost(remote, "git");
        if (!host || host === "?") continue;
        setGitHost(dest, host);
      }
    }
    const parts = dest.parts.flatMap((text2) => sanitize(text2, ctx.cwd));
    const hashes = /* @__PURE__ */ new Set();
    for (const part of parts) addShingles(part, hashes, Infinity);
    const keyPrints = /* @__PURE__ */ new Set();
    if (callPrints.size) {
      const fpOf = async (text2) => {
        for (const token of findSecrets(text2)) {
          const fp = await fingerprint(token, ctx.salt);
          if (callPrints.has(fp)) keyPrints.add(fp);
        }
        for (const fp of await knownInputFingerprints(text2, ctx.salt)) if (callPrints.has(fp)) keyPrints.add(fp);
      };
      for (const part of parts) await fpOf(part);
      for (const part of dest.parts) for (const [url] of part.matchAll(URL2)) {
        if (typedHost(url, "web")) await fpOf(url);
      }
    }
    result.push({
      name: dest.name,
      ...dest.host !== void 0 ? { host: dest.host } : {},
      ...dest.reaches !== void 0 ? { reaches: dest.reaches } : {},
      parts,
      hashes,
      keyPrints,
      ...dest.files ? { files: new Set(dest.files) } : {}
    });
  }
  return result;
}
async function configuredPushUrl(alias, git, local) {
  let name = alias;
  if (!name) {
    const branch = await git("symbolic-ref", "--quiet", "--short", "HEAD");
    if (branch) name = await git("config", "--get", `branch.${branch}.pushRemote`);
    name ??= await git("config", "--get", "remote.pushDefault");
    if (!name && branch) name = await git("config", "--get", `branch.${branch}.remote`);
    if (!name) {
      const remotes = await git("remote");
      name = remotes && !remotes.includes("\n") ? remotes : "origin";
    }
  }
  if (name === ".") return ".";
  const url = await git("remote", "get-url", "--push", "--", name);
  if (url || !alias) return url;
  return await local(alias) ? "." : void 0;
}

// ../kite/hooks/sensitivity.ts
var DEFAULT_ORDER = ["health", "salary", "money", "identity", "legal", "family", "personal"];
var sorted = /* @__PURE__ */ new WeakMap();
function classesOf(policy) {
  const held = sorted.get(policy);
  if (held !== void 0) return held;
  const names3 = Object.keys(policy.classes).filter((name) => name !== "secret");
  const words2 = [...DEFAULT_ORDER.filter((name) => names3.includes(name)), ...names3.filter((name) => !DEFAULT_ORDER.includes(name))];
  const cls = (name) => policy.classes[name];
  const outsideTalk = (level) => words2.filter((name) => cls(name).talkOnly !== true && levelOf(cls(name)) === level);
  const out = {
    words: words2,
    high: outsideTalk("high"),
    private: outsideTalk("private"),
    talk: words2.filter((name) => cls(name).talkOnly === true || name === "family" || name === "health")
  };
  sorted.set(policy, out);
  return out;
}
var CONTENT_SOURCES = ["meetings", "chat", "mail", "calendar", "shared"];
var CONTENT_SCAN = 2e4;
var SCAN = { label: 2e3, content: CONTENT_SCAN, note: 2e3 };
var SHORT_CONTENT = 600;
var EMPTY = [];
var DOCTOR = /(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+/g;
var NOTE_DOCTOR = /(?<![A-Za-z0-9])Dr\.?[ \t]+[A-Z][a-z]+/g;
var NOTE_LABELS = {
  money: [
    [/(?<![a-z0-9_-])(?:(?:bank|credit|debit|prepaid)[ \t_-]?cards?|iban|sort[ \t]+code|bsb|401\(?k\)?|403\(?b\)?|(?:roth[ \t]+)?ira)(?![a-z0-9_-])|银行卡|銀行卡|储蓄卡|儲蓄卡|借记卡|借記卡|卡号|卡號|(?<![创構构新重搭组組自修扩擴内內封其提递遞转轉外成社移初高选選命集当當空心手家打员員施加美分完开開务務进進发發运運流并並平可单單多每首本该該同换換整执執])(?:工|建|农|農|中|招|交)行卡|邮储卡|郵儲卡|银联|銀聯|支付宝(?:账号|账户|帐号|帐户)|支付寶(?:帳號|帳戶|賬號|賬戶)|微信(?:支付)?(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)|(?:证券|股票)账户|(?:證券|股票)帳戶|开户行|開戶行/gi, "value"],
    [/(?<![a-z0-9_-])(?:visa|master[ \t-]?card|amex|american[ \t]+express|discover[ \t]+card|jcb|maestro|diners(?:[ \t]+club)?|union[ \t-]?pay|cards?)(?![a-z0-9_-])|カード/gi, "card"],
    [/(?<![a-z0-9_-])(?:a\/c|acct(?:[ \t_-]*(?:no\.?|number|num|#))?|account[ \t_-]*(?:no\.?|number|num|#)|card[ \t_-]*(?:no\.?|num(?:ber)?|#)|cc[ \t_-]*(?:#|no\.?|num(?:ber)?)|checking|savings)(?:(?<=[#.])|(?![a-z0-9_-]))|收款(?:账户|账号|帐户|帐号|帳戶|帳號)|对公(?:账户|账号)|對公(?:帳戶|帳號)|(?:汇款|匯款|邮局|郵局)(?:账号|账户|帳號|帳戶)|口座番号|口座|普通預金|当座預金|支店|記号/gi, "number"]
  ],
  identity: [
    [/(?<![a-z0-9_-])(?:national[ \t]+insurance(?:[ \t]+(?:number|no\.?))?|ni[ \t]+number|nhs[ \t]+(?:number|no\.?)|aadhaa?r(?:[ \t]+(?:number|no\.?|card))?|social[ \t]+insurance[ \t]+number|tax[ \t]+file[ \t]+number|hkid|nino|itin|dl[ \t_-]*(?:#|no\.?|number)|medicare[ \t]+(?:number|no\.?|card)|personalausweis(?:[ \t_-]*(?:nr\.?|nummer))?|(?:my|his|her|your|their)[ \t]+social)(?:(?<=[#.])|(?![a-z0-9_-]))|マイナンバー|個人番号|パスポート(?:番号)?|運転免許証(?:番号)?|在留カード(?:番号)?|保険証(?:番号)?/gi, "value"],
    [/(?<![A-Za-z0-9_-])(?:SIN|NI|NHS|CPF|TFN|NRIC|BSN|PESEL|DNI|NIE|NIF|CURP|EIN)(?![A-Za-z0-9_-])/g, "value"],
    [/(?<![a-z0-9_-])pan(?:[ \t]+(?:card|number|no\.?))?(?![a-z0-9_-])/gi, "pan"],
    [/(?<![a-z0-9_-])my[ \t]+number(?![a-z0-9_-])/gi, "mynumber"]
  ],
  salary: [
    [/(?<![a-z0-9_-])(?:bonus(?:es)?|total[ \t]+comp(?:ensation)?|comp|tc|ctc|take[ \t-]?home(?:[ \t]+pay)?|base[ \t]+(?:pay|salary)|annual[ \t]+(?:pay|income)|(?:got|get|gets|getting|gave|a|my|pay)[ \t]+raise|(?:hourly|daily|day|consulting|billing)[ \t]+rate|(?:i|she|he|they)(?:[ \t]+(?:now|still|only|currently|probably))?[ \t]+(?:earn|earns|earned|earning|make|makes|made|making)|offer(?=[ \t]*:))(?![a-z0-9_-])|年収|月給|給料|給与|ボーナス|手取り|時給|年俸|賞与/gi, "amount"]
  ]
};
var compiled = /* @__PURE__ */ new WeakMap();
var compiledLoose = /* @__PURE__ */ new WeakMap();
function escape(text2) {
  return text2.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}
var FOLD_RUNS = "00C0:23:32:1 00D8:7:32:1 0100:24:1:2 0132:3:1:2 0139:8:1:2 014A:23:1:2 0178:1:-121:1 0179:3:1:2 0181:1:210:1 0182:2:1:2 0186:1:206:1 0187:1:1:1 0189:2:205:1 018B:1:1:1 018E:1:79:1 018F:1:202:1 0190:1:203:1 0191:1:1:1 0193:1:205:1 0194:1:207:1 0196:1:211:1 0197:1:209:1 0198:1:1:1 019C:1:211:1 019D:1:213:1 019F:1:214:1 01A0:3:1:2 01A6:1:218:1 01A7:1:1:1 01A9:1:218:1 01AC:1:1:1 01AE:1:218:1 01AF:1:1:1 01B1:2:217:1 01B3:2:1:2 01B7:1:219:1 01B8:1:1:1 01BC:1:1:1 01C4:1:2:1 01C5:1:1:1 01C7:1:2:1 01C8:1:1:1 01CA:1:2:1 01CB:9:1:2 01DE:9:1:2 01F1:1:2:1 01F2:2:1:2 01F6:1:-97:1 01F7:1:-56:1 01F8:20:1:2 0220:1:-130:1 0222:9:1:2 023A:1:10795:1 023B:1:1:1 023D:1:-163:1 023E:1:10792:1 0241:1:1:1 0243:1:-195:1 0244:1:69:1 0245:1:71:1 0246:5:1:2 0370:2:1:2 0376:1:1:1 037F:1:116:1 0386:1:38:1 0388:3:37:1 038C:1:64:1 038E:2:63:1 0391:17:32:1 03A3:9:32:1 03CF:1:8:1 03D8:12:1:2 03F4:1:-60:1 03F7:1:1:1 03F9:1:-7:1 03FA:1:1:1 03FD:3:-130:1 0400:16:80:1 0410:32:32:1 0460:17:1:2 048A:27:1:2 04C0:1:15:1 04C1:7:1:2 04D0:48:1:2 0531:38:48:1 1E00:75:1:2 1E9E:1:-7615:1 1EA0:48:1:2 FF21:26:32:1";
var FOLD = /* @__PURE__ */ new Map();
for (const run2 of FOLD_RUNS.split(" ")) {
  const [start, count, delta, step] = run2.split(":").map((part, i) => i === 0 ? parseInt(part, 16) : Number(part));
  for (let i = 0, code = start; i < count; i++, code += step) FOLD.set(code, code + delta);
}
function folded(text2, ascii) {
  let out;
  for (let i = 0; i < text2.length; i++) {
    const code = text2.charCodeAt(i);
    const to = code < 128 ? ascii && code >= 65 && code <= 90 ? code + 32 : code : FOLD.get(code) ?? code;
    if (to !== code) (out ??= text2.split(""))[i] = String.fromCharCode(to);
  }
  return out === void 0 ? text2 : out.join("");
}
var termKey = (raw) => folded(raw.trim(), true).replace(/[‘’]/g, "'");
function matcherOf(terms, isLoose) {
  const cache = isLoose ? compiledLoose : compiled;
  const held = cache.get(terms);
  if (held !== void 0) return held;
  const edge = isLoose ? "a-z0-9" : "a-z0-9_-";
  const head2 = `(?<![${edge}])`;
  const ascii = [];
  const other = [];
  for (const raw of terms) {
    const term = termKey(raw);
    if (term === "") continue;
    if (/^[\x20-\x7e]+$/.test(term)) {
      const tail = /[a-z0-9]$/.test(term) ? `(?![${edge}])` : "";
      const needsEdge = /^[a-z0-9]/.test(term);
      const spaces = isLoose ? /(?<![ -])-*[ ][ -]*/g : / +/g;
      const space = isLoose ? "[\\s-]" : "\\s";
      const body = escape(term).replace(spaces, (run2) => space + (run2.length === 1 ? "+" : `{${run2.length},}`));
      ascii.push([needsEdge, body + tail]);
    } else {
      other.push(term);
    }
  }
  const out = { other };
  if (ascii.length > 0) {
    const source = ascii.every(([needsEdge]) => needsEdge) ? head2 + "(?:" + ascii.map(([, body]) => body).join("|") + ")" : ascii.map(([needsEdge, body]) => needsEdge ? head2 + body : body).join("|");
    out.ascii = new RegExp(source, "gi");
  }
  cache.set(terms, out);
  return out;
}
function withoutExceptions(text2, terms, isLoose) {
  if (!terms?.length) return text2;
  const m = matcherOf(terms, isLoose);
  let out = text2;
  if (m.ascii !== void 0) {
    out = out.replace(m.ascii, (hit2) => " ".repeat(hit2.length));
  }
  for (const term of m.other) out = out.split(term).join(" ".repeat(term.length));
  return out;
}
function* regexHits(text2, name, ascii, limit = Infinity) {
  let count = 0;
  for (const pattern of [name === "health" ? DOCTOR : void 0, ascii]) {
    if (!pattern) continue;
    for (const [hit2] of text2.matchAll(pattern)) {
      yield hit2;
      if (++count > limit) break;
    }
  }
}
var QUOTED_CODE = /```[\s\S]*?```|`[^`\n\r\u2028\u2029]*`/g;
var ASCII_RUN = /[!-~]+/g;
var CJK_PATH = /(?<![A-Za-z0-9_])(?:[a-zA-Z]:)?[\/\\](?:[A-Za-z0-9_.-]{1,64}[\/\\]){1,8}[\u3400-\u9fff][\u3400-\u9fffA-Za-z0-9_.\/\\-]*/g;
var CJK_NICKNAME = /(?:[阿小老][\u3400-\u9fff]{1,2}|[A-Z][a-z]{1,29})的$/;
var OWNED_WORD = /[ \t*_]{1,8}([A-Za-z]{3,30})(?![A-Za-z0-9_-])/y;
var RELATION_LEAD = /(?<![A-Za-z0-9_'-])(?:[Mm]y|[Yy]our|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir|[A-Z][a-z]{0,29}'s|[A-Z][a-z]{0,28}s')[ \t]{1,8}(?:(?:little|big|older|younger|eldest|oldest|youngest|first|second|late|only|small|whole|extended|deceased|beloved|new|ex|twin|adopted|foster)[ \t]{1,8}){0,2}$/;
var INJURY = /(?<![a-z0-9_-])(?:broke|hurt|injured|sprained|twisted|fractured|dislocated)[ \t]+(?:my|your|our|his|her|their|the|a)[ \t]+(?:left[ \t]+|right[ \t]+)?(?:arm|leg|wrist|shoulder|ankle|foot|hand|back|neck|hip|knee|finger|toe|elbow|rib)(?![a-z0-9_-])/gi;
var DEBT = /(?<![a-z0-9_-])owe[sd]?(?:[ \t]+[a-z]{1,24}){0,3}(?=[ \t]+[$£€¥0-9])|(?<![a-z0-9_-])(?:earned|won|received|saved|made)[ \t]+(?:(?:some|a lot of|so much|the|prize)[ \t]+)?money(?![a-z0-9_-])/gi;
var PAY = /(?<![a-z0-9_-])pay(?:s|ing)?[ \t]+[a-z]{1,30}[ \t]+(?:[$£€¥]?[0-9]{1,7}[kK]?|[a-z]{3,12}[ \t]+(?:bucks|dollars))[ \t]+(?:a|an|per)[ \t]+(?:hour|day|week|month|year)(?![a-z0-9_-])/gi;
var MEMBER = /^(?:(?:this|self|obj|data|user|record|row|request|response|payload|model|params)\.)/i;
var EARNER = /(?<![A-Za-z0-9_'-])(?:(?:[Mm]y|[Hh]is|[Hh]er|[Tt]heir) )?([A-Z][a-z]{1,29}|[Ii]|he|she|they|you|we|boss|partner|wife|husband|brother|sister|mom|dad|manager|friend|colleague|coworker)(?:[ \t]{1,8}(?:now|still|only|currently|probably|reportedly|usually|just|is|was|are|am))?[ \t]{1,8}$/;
var INCOME = /(?<![a-z0-9_-])(?:earn(?:s|ed|ing)?|mak(?:e|es|ing)|made|tak(?:es?|ing)[ \t]+home|took[ \t]+home|bring(?:s|ing)?[ \t]+(?:home|in)|brought[ \t]+(?:in|home)|(?:get|gets|getting|got|is|are|was|were)[ \t]+paid|gross(?:es|ed|ing)?|net(?:s|ted|ting)?)(?=([ \t]{1,8}(?:(?:roughly|about|around|almost|over|under|nearly|approximately|just|more than|less than)[ \t]{1,8}){0,2}(?:(?:[$£€¥]|(?:usd|eur|gbp|cad|aud|rmb|cny)[ \t]{1,3})[ \t]?[0-9]|(?:[0-9]{1,9}(?:[.,][0-9]{1,3}){0,3}|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|a)(?:[ -](?:one|two|three|four|five|six|seven|eight|nine|hundred)){0,2})[ \t]{0,4}(?:k|grand|thousand|million|dollars?|bucks|pounds?|euros?|usd|gbp|eur|(?:a|an|per|each|every)[ \t]{1,4}(?:year|month|week|hour|day)|annually|monthly|yearly)(?![a-z0-9_-]))))/gi;
var CJK_INCOME = /(?:月入|年入|日入|(?:(?:每|一)(?:年|个?月|個月|周|週|天|小时|小時)|税后|稅後|税前|稅前)(?:(?:税后|稅後|税前|稅前)(?:能?[拿挣掙赚賺]|到手)?|能?(?:挣到?|掙到?|赚到?|賺到?|拿到?|领到?|領到?|到手|实发|實發|入账|入帳)))(?=((?:大概|差不多|大约|大約|约|約|有|是)?[ \t]{0,4}[¥￥$]?[0-9零〇一二两兩三四五六七八九十百千万萬亿億.,]{1,16}(?:[kKwW元块塊万萬千百亿億]|美元|人民币|人民幣)))/g;
var JOIN = /(?<![a-z0-9_-])(?:and|but|because|while|although|so|since|before|after)(?![a-z0-9_-])|所以|因为|因為|但是|不过|不過|虽然|雖然|同时|同時/gi;
var PRODUCT_MODIFIERS = /^(?:(?:的|证|證|权|權|科|医生|醫生|传票|申請|申请|延期|预约|預約|查询|查詢|审核|審核|上传|上傳|扫描|掃描|識別|识别|进度|進度|预测|預測|违约|違約|文书|直播|数据|資料|重置|报告|報告|记录|記錄|审批|管理|结果|結果|换算|计算|生成|文案|欠款|预约挂号|术后护理){1,3})$/;
var PERSONAL_EVENTS = { health: INJURY, money: DEBT, salary: PAY };
var CODE_MARK = /[.\\/@(]/;
var ASCII_RUN_ONLY = /^[!-~]+$/;
var CODE_SHAPE = /:\/\/|\\|(?<![A-Za-z0-9_])\/[A-Za-z0-9_.~-]|(?<![0-9])\/[^/]*\/|\/[0-9]*[^0-9/][^/]*\/|\/[0-9]+\/(?![0-9])|[A-Za-z0-9_]\.[A-Za-z_][A-Za-z0-9_]/;
var CALL = /[A-Za-z0-9_]\((?![0-9]|s\))/g;
var DESCRIPTION = /\((?![^)]{0,40}[a-z][A-Z])[A-Za-z\u3400-\u9fff](?:[A-Za-z0-9\u3400-\u9fff '&/+.-]|, ){0,39}\)/y;
var RUN_START = `<([{'"*@`;
var RUN_END = `.,;:!?)]}'"*>`;
var CODE_TAIL = ".,;:!?";
var DOCUMENT_FILE = /(?<=[A-Za-z0-9_)\]-])\.(?:pdf|docx?|odt|rtf|pages|txt|text|md|markdown|csv|tsv|xlsx?|ods|numbers|pptx?|odp|key|jpe?g|png|gif|hei[cf]|tiff?|bmp|webp|eml|msg|mbox|vcf|ics|zip|gz|tgz|tar|7z|rar|bz2|xz|dmg|mp3|m4a|wav|mp4|mov|epub|ofx|qfx)$/i;
var SOURCE_FILE = /(?<=[A-Za-z0-9_-])\.(?:py|pyi|pyx|ipynb|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|java|kt|kts|scala|swift|c|h|cc|cpp|cxx|hpp|cs|fs|rb|php|pl|lua|jl|dart|ex|exs|erl|hs|clj|sql|sh|bash|zsh|ps1|bat|css|scss|sass|less|vue|svelte|proto|graphql|gql|tf|gradle|wasm|so|dll|dylib|class|jar|prisma|sol)$/i;
var DATA_FILE = /(?<=[A-Za-z0-9_-])\.(?:json|jsonl|yaml|yml|toml|ini|cfg|conf|env|lock|xml|html?|map|snap|tmpl|j2|hbs|ejs)$/i;
var PROJECT_FILE = /^(?:(?:readme|changelog|changes|history|license|licence|copying|notice|authors|contributing|security|code_of_conduct|todo)\.[A-Za-z]+)$/i;
var PATH = /[/\\]/;
var CODE_FOLDER = /(?:^|[/\\:])(?:src|lib|libs|test|tests|spec|specs|fixture|fixtures|testdata|mock|mocks|assets|static|public|dist|build|vendor|node_modules|packages|docs|templates|examples|scripts|migrations|seeds)(?=[/\\:]|$)/i;
var PERSONAL_FOLDER = /(?:^|[/\\:])(?:personal|private|documents|desktop|downloads|pictures|photos|scans)(?=[/\\:]|$)/i;
var HOME_FOLDER = /^(?:(?:~|\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)[/\\][^/\\]+)/i;
var CODE_HOST = /:\/\/(?:[A-Za-z0-9-]+\.)*(?:github\.com|gitlab\.com|bitbucket\.org|githubusercontent\.com)(?![A-Za-z0-9.-])/i;
var WEB_HOST = /^(?:(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}(?::[0-9]{1,5})?)$/i;
var MAILBOX = /^(?:(?:mailto:)?[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z][A-Za-z0-9-]{1,62})$/i;
var SENTENCE_END = /[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f]|[.!?](?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|$)/g;
var CLAUSE_END = /[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f\uff0c\u3001\u2013\u2014()\uff08\uff09]|[.!?,](?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|$)|(?<=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])-(?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])/g;
var NAME_POSSESSIVE = /(?<![A-Za-z0-9_'])[A-Z][a-z]{1,29}'s(?![A-Za-z0-9])/g;
var CJK_NAME_POSSESSIVE = /[王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤張劉陳楊黃趙吳孫馬羅鄭謝許韓馮鄧蕭葉蘇魏呂盧鍾譚陸賈韋鄒閆龍陶賀顧龔萬錢嚴湯][\u4e00-\u9fff]{1,2}的/g;
var CAPITALIZED_WORD = /(?<![A-Za-z0-9_'])[A-Z][a-z]{1,14}(?![A-Za-z0-9_])/g;
var PERSON_TITLE = /(?<![A-Za-z0-9_])(?:CEO|CTO|CFO|COO|CIO|CPO|CMO|CISO|VP|SVP|EVP|GM|PM)(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?:ceo|cto|cfo|coo|cio|cpo|cmo|vp|candidate|owner|customer|client|patient|employee|colleague|coworker|co-worker|teammate|manager|intern|contractor|applicant|founder|co-?founder|boss|director|recruiter)'s(?![A-Za-z0-9])/gi;
var CJK_PERSON = /[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯](?:总|總|工|经理|經理|总监|總監|老师|老師|主管|主任|老板|老闆|律师|律師|医生|醫生|博士|教授|先生|女士|小姐|阿姨|姐|哥)/g;
var COMPOUND_GAP = /^(?:[ \t_/-]*(?:[A-Za-z0-9]{1,24}[ \t_/-]+){0,2})$/;
var FUNCTION_WORDS = new Set("a about after an and are as at be because been before but by during for from had has have he her his in into is it its my of on or our out over she since so than that the their them then they this through to until was we were when while with your".split(" "));
var CJK_NAME_BEFORE = /[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯][\u4e00-\u9fff]{1,2}$/;
var STRONG_VALUE = /(?<![0-9A-Za-z])[0-9*\u2022\u25cf#xX._]{3}[-. ][0-9*\u2022\u25cf#xX._]{2}[-. ][0-9]{4}(?![0-9])|(?<![*\u2022\u25cf#xX0-9A-Za-z])[*\u2022\u25cf#xX]{4}(?:[ -]?[*\u2022\u25cf#xX]{4}){0,2}[ -]?[0-9]{4}(?![0-9])|(?<![0-9])(?:[0-9]{4}[ -]?){3}[0-9]{1,7}(?![0-9])|(?<![0-9A-Za-z_])[A-Za-z]{1,2}[0-9]{6,9}(?![0-9A-Za-z_])|(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z]))[ \t]?(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])|(?<![0-9A-Za-z_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億)[ \t]?)?(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z])|(?:dollars?|bucks|euros?|pounds?|yuan|rupees?|yen)(?![A-Za-z])|元|块|美元|欧元|英镑|日元|港币|塊|歐元|英鎊|港幣|円)/gi;
var COUNTED_VALUE = /(?<![0-9A-Za-z_])[0-9]{8,}[Xx]?(?![0-9A-Za-z_])|(?<![0-9A-Za-z_.,'])[0-9]{1,3}(?:[,'_][0-9]{3}){1,5}(?![0-9]|[.,][0-9])/g;
var WEAK_VALUE = /(?<![A-Za-z0-9_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億|(?:\/|per[ \t]+)(?:h|hr|hour|mo|month|yr|year|annum|wk|week|day)(?![A-Za-z]))|(?<![A-Za-z0-9_.,])[0-9]{3,12}[.,][0-9]{2}(?![0-9]|[.,][0-9])|(?<![A-Za-z0-9_.,/#-])(?:[A-Za-z]{1,3}-?)?[0-9](?:[ -]?[0-9]){3,11}(?![0-9])|(?<![A-Za-z0-9_.,])[0-9]{1,3}(?:[. \u00a0][0-9]{3}){1,5}(?![0-9]|[.,][0-9])/gi;
var IDENTIFIER = /(?<![A-Za-z0-9_])(?=[A-Z0-9]{6,20}(?![A-Za-z0-9_]))(?=[A-Z]{0,5}[0-9])(?=(?:[A-Z]*[0-9]){2})(?![A-Z]+[0-9]{1,4}(?![A-Za-z0-9_]))(?![0-9]+(?![A-Za-z0-9_]))[A-Z0-9]{6,20}/g;
var NUMBER_AFTER_HASH = /[ \t]{0,2}[0-9]{4,19}(?![0-9])/y;
var MASKED_CARD = /(?<![*\u2022\u25cf#xX0-9A-Za-z])[*\u2022\u25cf#xX]{4}(?:[ -]?[*\u2022\u25cf#xX]{4}){0,2}[ -]?[0-9]{4}(?![0-9])/g;
var SHORT_MASK = /(?<![A-Za-z0-9*\u2022\u25cf#])[*\u2022\u25cfxX]{1,4}[ -]?[0-9]{4}(?![0-9])/g;
var PAYMENT_HANDLE = /(?:支付宝|支付寶|微信(?:支付)?)(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)[ \t]*(?::[ \t]*)?(?:[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}|wxid_[A-Za-z0-9_-]{3,40})/;
var TABLE_LINE = /(?<![^\n\r])[^\n\r]*(?:\|[^\n\r]*\||\t|,)[^\n\r]*/g;
var AMOUNT = /(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z]))[ \t]?(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])|(?<![0-9A-Za-z_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億)[ \t]?)?(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z])|(?:dollars?|bucks|euros?|pounds?|yuan|rupees?|yen)(?![A-Za-z])|元|块|美元|欧元|英镑|日元|港币|塊|歐元|英鎊|港幣|円)|(?<![A-Za-z0-9_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億|(?:\/|per[ \t]+)(?:h|hr|hour|mo|month|yr|year|annum|wk|week|day)(?![A-Za-z]))/gi;
var PAN = /(?<![A-Za-z0-9])[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z](?![A-Za-z0-9])/g;
var MY_NUMBER = /(?<![0-9])[0-9]{4}[ -]?[0-9]{4}[ -]?[0-9]{4}(?![0-9])/g;
var SORT_CODE_ACCOUNT = /(?<![0-9])[0-9]{2}-[0-9]{2}-[0-9]{2}[ ,]{1,2}[0-9]{8}(?![0-9])/g;
var UPI_ID = /(?<![A-Za-z0-9])upi(?:[ \t_-]?(?:id|handle|vpa|address))?[ \t]*(?:[:=][ \t]*)?[A-Za-z0-9._-]{2,64}@[A-Za-z]{2,32}(?![A-Za-z0-9.@])/i;
var LAST_DIGITS_VALUE = /(?:尾号|尾號|尾数|尾數|下4桁|下四桁)[ \t]*[0-9]{4}(?![0-9])/g;
var CARD_MENTION = /卡|カード|(?<![A-Za-z0-9])cards?(?![A-Za-z0-9])/i;
var ACCOUNT_WORD = /(?<![A-Za-z0-9])(?:routing|aba|rtn|accounts?|acct|checking|savings|ach|wire|bank(?:ing)?|deposit)(?![A-Za-z0-9])|账户|账号|帐户|帐号|帳戶|帳號|賬戶|賬號|银行|銀行|汇款|匯款|电汇|電匯/gi;
var LINE = /[^\n\r\u2028\u2029]+/g;
var CELL_COMMA = /,(?=[^0-9\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])/g;
var PLAIN_YEAR = /^(?:(?:19|20)[0-9]{2}|(?:19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2})$/;
var LAST_DIGITS = /(?<![A-Za-z0-9])(?:last|final|ending|ends)(?![A-Za-z0-9])|尾号|尾数|尾號|尾數|[后後末][四4]位|下[四4]桁/i;
var UNIT_AFTER = /[ \t]{0,2}(%|[A-Za-z]{1,12})(?![A-Za-z])/y;
var WORD_BEFORE = /(?<![A-Za-z])([A-Za-z]{1,12})[ \t]{0,2}[:#]?[ \t]{0,2}$/;
var PORT_AFTER_HOST = /[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*(?:\.[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*|localhost|:\/\/[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff/:@]+):$/i;
var LETTERS_AT = /[A-Za-z]+/y;
var UNITS = /* @__PURE__ */ new Set(["%", "accounts", "attempts", "b", "byte", "bytes", "calls", "cases", "characters", "chars", "cols", "columns", "commits", "connections", "conns", "cores", "customers", "d", "day", "days", "docs", "em", "entries", "entry", "errors", "event", "events", "fields", "file", "files", "gb", "gib", "h", "hour", "hours", "hr", "hrs", "ids", "invoices", "item", "items", "iterations", "jobs", "kb", "keys", "kib", "line", "lines", "loc", "mb", "messages", "mib", "min", "mins", "minute", "minutes", "mo", "month", "months", "ms", "msec", "msgs", "nodes", "ops", "orders", "pages", "percent", "pods", "points", "pt", "px", "qps", "queries", "record", "records", "req", "reqs", "request", "requests", "results", "retries", "row", "rows", "rps", "rules", "s", "sec", "second", "seconds", "secs", "steps", "tasks", "tb", "tests", "threads", "times", "token", "tokens", "tps", "transactions", "tries", "user", "users", "week", "weeks", "wk", "words", "workers", "year", "years", "yr"]);
var REFERENCES = /* @__PURE__ */ new Set(["attempt", "batch", "bug", "bugs", "build", "builds", "chapter", "column", "commit", "cve", "epic", "err", "error", "errors", "ext", "figure", "http", "https", "iso", "issue", "issues", "item", "job", "line", "lines", "mr", "node", "option", "page", "phase", "pid", "port", "ports", "pr", "prs", "ref", "region", "release", "rfc", "room", "round", "row", "rule", "run", "section", "sprint", "status", "step", "story", "table", "task", "ticket", "tickets", "timeout", "timeouts", "ver", "version", "vlan", "zone"]);
var DIGIT = /[0-9\uff10-\uff19]/;
var TIMES = /(?<![A-Za-z0-9])[0-9]{1,2}(?::[0-9]{2})?[ \t]?(?:am|pm)(?![A-Za-z0-9])|(?<![A-Za-z0-9:])[0-9]{1,2}:[0-9]{2}(?![0-9:])(?![ \t]?(?:utc|gmt|z)(?![A-Za-z0-9]))|(?<![A-Za-z0-9])[0-9]{1,2}(?:st|nd|rd|th)(?![A-Za-z0-9])(?![ \t]*-[ \t]*party)(?![ \t]+(?:attempts?|tries|try|retry|retries|pass|passes|runs?|calls?|requests?|times?|iterations?|pages?|rows?|columns?|items?|steps?|lines?|fields?|bytes?|characters?|digits?|batch|batches|levels?|layers?|nodes?|shards?|replicas?|workers?|versions?|releases?|builds?|tests?|cases?|records?|entry|entries|tokens?|rounds?|chunks?|frames?|slots?|tiers?|tabs?|queries|query|percentiles?|party|parties)(?![A-Za-z0-9]))|(?<![0-9])[0-9]{1,2}[号日](?!志|集群|节点|机|服务器|库|表|实例|分片|环境|版|端口|字段|进程|线程|队列)/gi;
var SPACE = /\s/;
var EMPHASIS = "*_";
var compareSpans = (a, b) => a[0] - b[0] || a[1] - b[1];
var RELATIONS = [...PERSON_RULES.relation, ...KINSHIP];
var STANDALONE = new Map(Object.entries(DEFAULT_POLICY.classes).map(([name, cls]) => [name, new Set(cls.words?.filter((term) => !cls.context?.includes(term)))]));
var splits = /* @__PURE__ */ new WeakMap();
function splitOf(cls) {
  const held = splits.get(cls);
  if (held !== void 0) return held;
  const marked = new Set(cls.tier === "never" ? EMPTY : (cls.context ?? EMPTY).map(termKey));
  const alone = [];
  const cued = [];
  for (const term of cls.words ?? EMPTY) {
    const target = marked.has(termKey(term)) ? cued : alone;
    target.push(term);
  }
  const out = { alone: matcherOf(alone, false), cued: matcherOf(cued, false) };
  splits.set(cls, out);
  return out;
}
function spansOf(text2, m) {
  const out = [];
  if (m.ascii !== void 0) for (const hit2 of text2.matchAll(m.ascii)) out.push([hit2.index, hit2.index + hit2[0].length]);
  for (const term of m.other) {
    for (let at = text2.indexOf(term); at >= 0; at = text2.indexOf(term, at + term.length)) out.push([at, at + term.length]);
  }
  return out;
}
function stripStart(run2) {
  let start = 0;
  while (start < run2.length && RUN_START.includes(run2[start])) start++;
  return run2.slice(start);
}
var pathOf = (core) => core.split("#")[0].split("?")[0];
function documentOf(run2, call) {
  const started = stripStart(run2);
  const lead = run2.length - started.length;
  const core = trimEnd(started, RUN_END);
  const path = pathOf(core);
  const end = lead + core.length;
  if (SOURCE_FILE.test(path)) return null;
  const found = DOCUMENT_FILE.exec(path);
  const extension = (hit2) => [lead + hit2.index, lead + hit2.index + hit2[0].length];
  if (found !== null && core.includes("://") && !CODE_HOST.test(core)) return { extension: extension(found), cue: true };
  const personal = PERSONAL_FOLDER.test(core);
  const home = HOME_FOLDER.exec(core);
  const folders = home === null ? core : core.slice(home[0].length);
  if (!personal && (call || CODE_FOLDER.test(folders) || DATA_FILE.test(path))) return null;
  if (found !== null) return { extension: extension(found), cue: personal || PATH.test(path) || !PROJECT_FILE.test(path) };
  if (personal || home || core.includes("://") || WEB_HOST.test(core) && !MEMBER.test(core)) return { extension: [end, end], cue: personal };
  return null;
}
function holdsCall(view, start, text2) {
  for (const hit2 of text2.matchAll(CALL)) {
    DESCRIPTION.lastIndex = start + hit2.index + hit2[0].length - 1;
    if (!DESCRIPTION.test(view)) return true;
  }
  return false;
}
function showsCode(text2, call) {
  if (call || CODE_SHAPE.test(text2)) return true;
  const path = pathOf(trimEnd(text2, RUN_END));
  return DOCUMENT_FILE.test(path) || SOURCE_FILE.test(path) || DATA_FILE.test(path);
}
function maskQuotes(read, code) {
  return read.replace(QUOTED_CODE, (hit2, at) => {
    const inner = hit2.slice(1, -1);
    if (!hit2.startsWith("``") && ASCII_RUN_ONLY.test(inner)) {
      const found = documentOf(inner, holdsCall(inner, 0, inner));
      if (found !== null && found.cue) return ` ${inner} `;
    }
    code.push([at, at + hit2.length]);
    return " ".repeat(hit2.length);
  });
}
function blankCode(read) {
  const code = [];
  const documents = [];
  let cue = false;
  const view = maskQuotes(read, code).replace(CJK_PATH, (path, start) => {
    if (PERSONAL_FOLDER.test(path) || HOME_FOLDER.test(path)) return path;
    code.push([start, start + path.length]);
    return " ".repeat(path.length);
  });
  if (!CODE_MARK.test(view)) return { view, code, documents, cue };
  const blanks = [];
  const classify = (text2, begin) => {
    if (text2.includes("@") && MAILBOX.test(trimEnd(stripStart(text2), RUN_END))) {
      documents.push([begin, begin + text2.length]);
      return;
    }
    const call = holdsCall(view, begin, text2);
    if (!showsCode(text2, call)) return;
    const document = documentOf(text2, call);
    if (document === null) {
      const stop = begin + trimEnd(text2, CODE_TAIL).length;
      blanks.push([begin, stop]);
      code.push([begin, stop]);
      return;
    }
    documents.push([begin, begin + text2.length]);
    cue ||= document.cue;
    const [low, high] = document.extension;
    if (low < high) blanks.push([begin + low, begin + high]);
  };
  for (const run2 of view.matchAll(ASCII_RUN)) {
    const text2 = run2[0];
    if (!CODE_MARK.test(text2)) continue;
    const link2 = text2.indexOf("](");
    if (link2 >= 0) {
      classify(text2.slice(0, link2 + 1), run2.index);
      classify(text2.slice(link2 + 2), run2.index + link2 + 2);
    } else {
      classify(text2, run2.index);
    }
  }
  if (blanks.length === 0) return { view, code, documents, cue };
  let out = "";
  let at = 0;
  for (const [begin, stop] of blanks) {
    out += view.slice(at, begin) + " ".repeat(stop - begin);
    at = stop;
  }
  return { view: out + view.slice(at), code, documents, cue };
}
function compoundGap(gap, most) {
  if (PRODUCT_MODIFIERS.test(gap)) return true;
  if (!COMPOUND_GAP.test(gap)) return false;
  const words2 = gap.match(/[A-Za-z0-9]+/g) ?? [];
  return words2.length <= most && !words2.some((word2) => FUNCTION_WORDS.has(word2.toLowerCase()));
}
function lowerBound(values, value) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = lo + hi >> 1;
    if (values[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
var endsOf = (view, pattern) => [...view.matchAll(pattern)].map((hit2) => hit2.index);
function around(ends, start, end, size) {
  const at = lowerBound(ends, start);
  const after = lowerBound(ends, end);
  return [at > 0 ? ends[at - 1] + 1 : 0, after < ends.length ? ends[after] : size];
}
var isRow = (line) => line.split("|").length > 2 || line.includes("	") || (line.match(CELL_COMMA)?.length ?? 0) >= 2;
function isReference(view, start, end) {
  UNIT_AFTER.lastIndex = end;
  const after = UNIT_AFTER.exec(view);
  if (after !== null && UNITS.has(after[1].toLowerCase())) return true;
  const head2 = view.slice(Math.max(0, start - 30), start);
  if (head2.endsWith("#") || namedReference(view, start, end)) return true;
  const word2 = WORD_BEFORE.exec(head2);
  if (word2 !== null && REFERENCES.has(word2[1].toLowerCase())) return true;
  return PORT_AFTER_HOST.test(head2);
}
function namedReference(view, start, end) {
  LETTERS_AT.lastIndex = start;
  const prefix = LETTERS_AT.exec(view.slice(0, end))?.[0].toLowerCase();
  return prefix !== void 0 && (REFERENCES.has(prefix) || prefix === "v");
}
function myNumber(digits) {
  let total = 0;
  for (let at = 0; at < 11; at++) total += (digits.charCodeAt(10 - at) - 48) * (at < 6 ? at + 2 : at - 4);
  const rest = total % 11;
  return digits.charCodeAt(11) - 48 === (rest <= 1 ? 0 : 11 - rest);
}
function tableColumns(view) {
  const found = [];
  const lines = [...view.matchAll(TABLE_LINE)];
  let at = 0;
  while (at < lines.length) {
    let stop = at + 1;
    while (stop < lines.length && lines[stop].index <= lines[stop - 1].index + lines[stop - 1][0].length + 2) stop++;
    if (stop - at > 1) {
      const tail = lines[Math.min(stop, at + 21) - 1];
      found.push([[lines[at].index, lines[at].index + lines[at][0].length], [lines[at + 1].index, tail.index + tail[0].length]]);
    }
    at = stop;
  }
  for (const hit2 of view.matchAll(SQL_INSERT)) {
    const first = hit2.index + 1;
    const second = hit2.index + hit2[0].length - 1 - hit2[2].length;
    found.push([[first, first + hit2[1].length], [second, second + hit2[2].length]]);
  }
  return found;
}
function valueFamilies(view, sentenceEnds, clauseEnds) {
  const families = /* @__PURE__ */ new Map();
  const money = ibans(view, !TEST_CONTEXT.test(view)) ? ["iban"] : [];
  let accounts;
  const namedAccount = (start, end) => {
    accounts ??= [...view.matchAll(ACCOUNT_WORD)].map((hit2) => hit2.index);
    const [low, high] = around(sentenceEnds(), start, end, view.length);
    return anyBetween(accounts, low, high - 1);
  };
  if (routingNumbers(view).some((start) => namedAccount(start, start + 9))) money.push("routing number");
  if ([...view.matchAll(SORT_CODE_ACCOUNT)].some((hit2) => namedAccount(hit2.index, hit2.index + hit2[0].length))) money.push("sort code");
  if (UPI_ID.test(view)) money.push("upi id");
  const handle = PAYMENT_HANDLE.exec(view);
  if (handle !== null) money.push(handle[0].slice(0, 4));
  let checkedUntil = 0;
  for (const hit2 of view.matchAll(LAST_DIGITS_VALUE)) {
    if (hit2.index < checkedUntil) continue;
    const [low, high] = around(clauseEnds(), hit2.index, hit2.index + hit2[0].length, view.length);
    checkedUntil = high;
    if (CARD_MENTION.test(view.slice(low, high))) {
      money.push(hit2[0].slice(0, 2));
      break;
    }
  }
  if (money.length > 0) families.set("money", money);
  if (residentIds(view)) families.set("identity", ["resident id"]);
  return families;
}
function valuesOf(read) {
  const view = valueView(read);
  let lastDigits;
  let tests;
  let weak;
  let strong;
  let sentences;
  let spans;
  let starts;
  let kinds;
  let clauses;
  let columns;
  let families;
  const last = () => lastDigits ??= LAST_DIGITS.test(view);
  const testSpans = () => tests ??= TEST_CONTEXT.test(view) ? [...publishedCardSpans(view), ...exampleIbanSpans(view)].sort(compareSpans) : [];
  let testStarts;
  const inTest = (at) => {
    const found = testSpans();
    if (found.length === 0) return false;
    const index = lowerBound(testStarts ??= found.map(([start]) => start), at + 1) - 1;
    return index >= 0 && at < found[index][1];
  };
  const sentenceEnds = () => sentences ??= endsOf(read, SENTENCE_END);
  const clauseEnds = () => clauses ??= endsOf(read, CLAUSE_END);
  function* candidates(...patterns) {
    for (const pattern of patterns) {
      const reference = pattern === STRONG_VALUE ? namedReference : isReference;
      const needsContext = pattern === WEAK_VALUE || pattern === IDENTIFIER;
      for (const hit2 of view.matchAll(pattern)) {
        if (needsContext && !last() && PLAIN_YEAR.test(hit2[0])) continue;
        if (!inTest(hit2.index) && !reference(view, hit2.index, hit2.index + hit2[0].length)) yield hit2;
      }
    }
  }
  const weakOf = () => weak ??= ascending([...candidates(WEAK_VALUE, IDENTIFIER)].map((hit2) => hit2.index));
  const strongOf = () => {
    if (strong !== void 0) return strong;
    if (!candidates(STRONG_VALUE, COUNTED_VALUE).next().done) return strong = true;
    const rows = [...view.matchAll(LINE)].filter((line) => isRow(line[0])).map((line) => [line.index, line.index + line[0].length]);
    const begins = rows.map(([begin]) => begin);
    strong = rows.length > 0 && weakOf().some((at) => {
      const row = lowerBound(begins, at + 1) - 1;
      return row >= 0 && at < rows[row][1];
    });
    return strong;
  };
  const candidateSpans = () => {
    if (spans === void 0) {
      const found = /* @__PURE__ */ new Map();
      for (const hit2 of candidates(STRONG_VALUE, COUNTED_VALUE, WEAK_VALUE, IDENTIFIER)) {
        const start = hit2.index;
        const end = start + hit2[0].length;
        if (new Set(hit2[0].replace(/[^0-9]+/g, "")).size > 1) found.set(`${start}:${end}`, [start, end]);
      }
      spans = [...found.values()].sort(compareSpans);
    }
    return spans;
  };
  const startsOf = () => starts ??= ascending([...new Set(candidateSpans().map(([start]) => start))]);
  const digitsIn = ([start, end]) => view.slice(start, end).replace(/[^0-9]+/g, "").length;
  const kindStarts = (kind) => {
    if (kinds === void 0) {
      const unique = (found) => ascending([...new Set(found)]);
      const masked = [...[...view.matchAll(MASKED_CARD)].map((hit2) => hit2.index), ...[...view.matchAll(SHORT_MASK)].map((hit2) => hit2.index)];
      const cards = [...view.matchAll(CARD_NUMBER)].filter((hit2) => !inTest(hit2.index)).map((hit2) => hit2.index);
      const short = last() ? candidateSpans().filter((span) => digitsIn(span) >= 4).map(([start]) => start) : [];
      const number = candidateSpans().filter((span) => digitsIn(span) >= 6).map(([start]) => start);
      const amounts = [...candidates(AMOUNT)].map((hit2) => hit2.index);
      kinds = /* @__PURE__ */ new Map([
        ["card", unique([...cards, ...masked, ...short])],
        ["number", unique([...number, ...masked, ...cards, ...short])],
        ["amount", unique(amounts)],
        ["pan", [...view.matchAll(PAN)].map((hit2) => hit2.index)],
        ["mynumber", [...view.matchAll(MY_NUMBER)].filter((hit2) => myNumber(hit2[0].replace(/[^0-9]+/g, ""))).map((hit2) => hit2.index)]
      ]);
    }
    return kinds.get(kind);
  };
  const columnsOf = () => columns ??= tableColumns(view);
  const heads = (end, found) => columnsOf().some(([[low, high], [first, stop]]) => low < end && end <= high && anyBetween(found, first, stop - 1));
  return {
    labels(start, end) {
      if (strongOf()) return true;
      const found = weakOf();
      if (found.length === 0) return false;
      const [low, high] = around(sentenceEnds(), start, end, view.length);
      return anyBetween(found, low, start - 1) || anyBetween(found, end, high - 1);
    },
    follows(kind) {
      return (_start, end) => {
        if (view[end - 1] === "#") {
          NUMBER_AFTER_HASH.lastIndex = end;
          const numberMatch = NUMBER_AFTER_HASH.exec(view);
          if (numberMatch !== null && (numberMatch[0].trim().length >= 6 || last())) return true;
        }
        const found = kind === "value" ? startsOf() : kindStarts(kind);
        if (found.length === 0) return false;
        const ends = kind === "amount" ? sentenceEnds() : clauseEnds();
        const boundaryIndex = lowerBound(ends, end);
        return anyBetween(found, end, (boundaryIndex < ends.length ? ends[boundaryIndex] : view.length) - 1) || heads(end, found);
      };
    },
    families: () => families ??= valueFamilies(view, sentenceEnds, clauseEnds)
  };
}
function firstCounting(text2, term, counts) {
  for (let at = text2.indexOf(term); at >= 0; at = text2.indexOf(term, at + term.length)) {
    if (counts(at, at + term.length)) return true;
  }
  return false;
}
function anyBetween(points, low, high) {
  const at = lowerBound(points, low);
  return at < points.length && points[at] <= high;
}
var ascending = (values) => values.sort((a, b) => a - b);
function surroundingsOf(view, code, documents, cue, cues) {
  let named;
  const nameView = () => named ??= withoutExceptions(view, cues.except, false);
  let personal;
  let purchases;
  let possessiveEnds;
  let software;
  let clauses;
  let sentences;
  let joins;
  let people;
  const personalEdges = () => {
    if (personal === void 0) {
      const found = spansOf(nameView(), matcherOf(cues.personal ?? EMPTY, false));
      for (const hit2 of view.matchAll(TIMES)) found.push([hit2.index, hit2.index + hit2[0].length]);
      for (const hit2 of nameView().matchAll(NAME_POSSESSIVE)) found.push([hit2.index, hit2.index + hit2[0].length]);
      personal = [ascending(found.map(([start]) => start)), ascending(found.map(([, end]) => end))];
    }
    return personal;
  };
  const possessives = () => {
    if (possessiveEnds === void 0) {
      const ends = spansOf(nameView(), matcherOf(cues.possessive ?? EMPTY, false)).map(([, stop]) => stop);
      for (const pattern of [NAME_POSSESSIVE, CJK_NAME_POSSESSIVE]) for (const hit2 of nameView().matchAll(pattern)) ends.push(hit2.index + hit2[0].length);
      possessiveEnds = ascending(ends);
    }
    return possessiveEnds;
  };
  let owned;
  const ownedWords = () => {
    if (owned === void 0) {
      owned = /* @__PURE__ */ new Set();
      for (const end of possessives()) {
        OWNED_WORD.lastIndex = end;
        const word2 = OWNED_WORD.exec(nameView());
        if (word2) owned.add(word2[1].toLowerCase());
      }
    }
    return owned;
  };
  const peopleOf2 = () => {
    if (people === void 0) {
      const names3 = givenNames();
      const found = [...nameView().matchAll(CAPITALIZED_WORD)].filter((hit2) => names3.has(hit2[0])).map((hit2) => hit2.index);
      for (const pattern of [PERSON_TITLE, CJK_PERSON]) for (const hit2 of nameView().matchAll(pattern)) found.push(hit2.index);
      people = ascending(found);
    }
    return people;
  };
  const documentStarts = documents.map(([start]) => start);
  const inside = ([begin, stop]) => {
    const at = lowerBound(documentStarts, begin + 1) - 1;
    return at >= 0 && documents[at][1] >= stop;
  };
  const softwareEdges = () => {
    if (software === void 0) {
      const words2 = spansOf(view, matcherOf(cues.software ?? EMPTY, false));
      const found = [...documents.length > 0 ? words2.filter((span) => !inside(span)) : words2, ...code];
      found.sort(compareSpans);
      software = [found.map(([begin]) => begin), found.map(([, stop]) => stop)];
    }
    return software;
  };
  const signals = /* @__PURE__ */ new Map();
  const points = (key) => {
    const cached = signals.get(key);
    if (cached !== void 0) return cached;
    const terms = key === "relation" ? RELATIONS : PERSON_RULES[key];
    const text2 = key === "pronoun" ? nameView() : view;
    const spans = spansOf(text2, matcherOf(terms, false));
    const starts = ascending(spans.filter((span) => !inside(span)).map(([start]) => start));
    signals.set(key, starts);
    return starts;
  };
  const compound = (starts, end, high) => {
    const next = starts[lowerBound(starts, end)];
    return next !== void 0 && next < high && next - end <= 64 && compoundGap(view.slice(end, next), 2);
  };
  return {
    product(end) {
      const ends = clauses ??= endsOf(view, CLAUSE_END);
      return compound(points("objects"), end, ends[lowerBound(ends, end)] ?? view.length);
    },
    interfaceOf(start, end) {
      const [low, high] = around(clauses ??= endsOf(view, CLAUSE_END), start, end, view.length);
      return compound(points("interfaces"), end, high) || compound(points("form"), end, high) && anyBetween(points("work"), low, high - 1);
    },
    income(start, end, amountEnd) {
      const [low, high] = around(clauses ??= endsOf(view, CLAUSE_END), start, end, view.length);
      const [left, right] = around(joins ??= endsOf(view, JOIN), start, end, view.length);
      if (anyBetween(points("business"), Math.max(low, left), Math.min(high, right) - 1)) return void 0;
      UNIT_AFTER.lastIndex = amountEnd;
      const unit = UNIT_AFTER.exec(view);
      if (unit && UNITS.has(unit[1].toLowerCase())) return void 0;
      if (view.charCodeAt(start) < 128) {
        const prefix = nameView().slice(Math.max(low, start - 64), start);
        const earner = EARNER.exec(prefix);
        if (earner) {
          if (PERSON_RULES.organizations.includes(earner[1].toLowerCase())) return void 0;
          start -= prefix.length - earner.index;
        } else if (start - low > 8 || prefix.trim()) return void 0;
      }
      return [start, end];
    },
    person(name, start, end, strong = false) {
      let [low, high] = around(clauses ??= endsOf(view, CLAUSE_END), start, end, view.length);
      const has = (key) => anyBetween(points(key), low, high - 1);
      if (compound(points("objects"), end, high)) return false;
      if (cue && inside([start, end])) return true;
      if ((has("generic") || has("work")) && (has("experience") || has("pronoun") || has("first") || anyBetween(peopleOf2(), low, high - 1))) {
        const [left, right] = around(joins ??= endsOf(view, JOIN), start, end, view.length);
        low = Math.max(low, left);
        high = Math.min(high, right);
      }
      if (has("generic")) return false;
      let before = start;
      while (before > 0 && (SPACE.test(view[before - 1]) || EMPHASIS.includes(view[before - 1]))) before--;
      const prefix = nameView().slice(Math.max(0, before - 31), before);
      const owner = anyBetween(possessives(), before, start) || CJK_NICKNAME.test(prefix);
      if (compound(softwareEdges()[0], end, high) && !(owner && name === "family")) return false;
      if (owner) return true;
      if (has("work") && (name !== "immigration" || anyBetween(points("work"), low, start - 1) || anyBetween(points("work"), end, high - 1))) return false;
      if (anyBetween(peopleOf2(), low, high - 1) || CJK_NAME_BEFORE.test(prefix)) return true;
      if (has("relation") || strong || has(name) || has("first") || has("pronoun")) return true;
      if (before > low && view[before - 1] !== ",") return false;
      while (end < high && SPACE.test(view[end])) end++;
      return end === high;
    },
    admits(text2, start, end, event) {
      let before = start;
      while (before > 0 && (SPACE.test(text2[before - 1]) || EMPHASIS.includes(text2[before - 1]))) before--;
      if (anyBetween(possessives(), before, start) || CJK_NICKNAME.test(text2.slice(Math.max(0, before - 31), before))) return true;
      const [low, high] = around(clauses ??= endsOf(view, CLAUSE_END), start, end, text2.length);
      if (/^receipts?$/i.test(text2.slice(start, end))) {
        purchases ??= ascending(spansOf(view, matcherOf(PURCHASE_CUES, false)).map(([begin]) => begin));
        if (!anyBetween(purchases, low, high - 1)) return false;
      }
      if (cue) return true;
      const [begins, stops] = softwareEdges();
      const first = lowerBound(begins, low);
      const last = lowerBound(begins, high);
      let outside = false;
      for (let at = first; at < last; at++) {
        if (begins[at] < start || begins[at] >= end || stops[at] > end) {
          outside = true;
          break;
        }
      }
      if (!outside) return true;
      const after = lowerBound(begins, end);
      if (after < last && begins[after] - end <= 64 && compoundGap(text2.slice(end, begins[after]), 2)) {
        const words2 = text2.slice(start, begins[after]).match(/[A-Za-z0-9]+/g) ?? [];
        return words2.some((word2) => ownedWords().has(word2.toLowerCase()));
      }
      const [starts, ends] = personalEdges();
      if (anyBetween(ends, low + 1, start) || anyBetween(starts, end, high - 1)) return true;
      const experienced = event && anyBetween(points("experience"), low, high - 1);
      const [left, right] = around(sentences ??= endsOf(view, SENTENCE_END), start, end, text2.length);
      if (!experienced && !anyBetween(peopleOf2(), left, right - 1) && !CJK_NAME_BEFORE.test(nameView().slice(Math.max(0, start - 3), start))) return false;
      const wordIndex = lowerBound(begins, start);
      for (let at = wordIndex - 1; at >= Math.max(0, wordIndex - 3); at--) {
        if (stops[at] <= start && start - stops[at] <= 32 && compoundGap(view.slice(stops[at], start), 1)) return false;
      }
      return true;
    }
  };
}
function noteWordsFound(read, policy, talk, plain) {
  const found = /* @__PURE__ */ new Map();
  const { view: blanked, code, documents, cue } = blankCode(read);
  const around2 = surroundingsOf(blanked, code, documents, cue, policy.cues ?? {});
  const values = DIGIT.test(read) || read.includes("@") ? valuesOf(plain) : void 0;
  for (const name of classesOf(policy).words) {
    const cls = policy.classes[name];
    if (cls.talkOnly && !talk) continue;
    const raw = withoutExceptions(read, cls.except, false);
    const own = blanked !== read ? withoutExceptions(blanked, cls.except, false) : raw;
    const personal = STANDALONE.has(name) && Object.hasOwn(PERSON_RULES, name) && cls.tier !== "never";
    const labels = values && (!personal || name === "money" || name === "salary") ? (start, end) => values.labels(start, end) && !(personal && around2.product(end)) : void 0;
    const admits = (start, end) => {
      if (name === "identity" && around2.interfaceOf(start, end)) return false;
      return around2.admits(own, start, end, personal) && (!personal || around2.person(name, start, end));
    };
    const standalone = (start, end) => {
      const hit2 = raw.slice(start, end);
      if (hit2 !== own.slice(start, end)) return true;
      if (name === "identity" && cls.tier !== "never" && STANDALONE.get(name)?.has(hit2.toLowerCase().replace(/\s+/g, " ")) && around2.interfaceOf(start, end)) return false;
      if (!personal) return true;
      return !STANDALONE.get(name)?.has(hit2.toLowerCase().replace(/\s+/g, " ")) || around2.person(name, start, end, true);
    };
    const { alone, cued } = splitOf(cls);
    const seen = /* @__PURE__ */ new Set();
    const labeling = /* @__PURE__ */ new Set();
    let count = 0;
    const builtins = values !== void 0 && NOTE_LABELS[name] !== void 0 ? NOTE_LABELS[name] : [];
    const wide = builtins.length > 0 ? valueView(raw) : raw;
    const scans = [
      [name === "health" ? NOTE_DOCTOR : void 0, void 0, cls.tier === "never" ? raw : own],
      [alone.ascii, standalone, raw],
      [labels ? cued.ascii : void 0, labels, raw],
      ...builtins.map(([pattern, kind]) => [pattern, values.follows(kind), wide]),
      [cued.ascii, admits, own]
    ];
    for (const [pattern, counts, text2] of scans) {
      if (pattern === void 0) continue;
      for (const hit2 of text2.matchAll(pattern)) {
        if (counts === admits && labeling.has(hit2.index)) continue;
        if (counts !== void 0 && !counts(hit2.index, hit2.index + hit2[0].length)) continue;
        if (counts !== void 0 && counts !== admits && counts !== standalone) labeling.add(hit2.index);
        seen.add(hit2[0].toLowerCase().replace(/\s+/g, " "));
        if (++count > 50) break;
      }
    }
    for (const term of alone.other) if (firstCounting(raw, term, standalone)) seen.add(term);
    for (const term of cued.other) {
      if (labels !== void 0 && firstCounting(raw, term, labels) || firstCounting(own, term, admits)) seen.add(term);
    }
    const terms = NOTE_TERMS[name];
    if (terms && !seen.size) {
      const rule2 = name === "identity" ? "immigration" : name;
      const direct = cls.tier === "never";
      const source = direct ? raw : own;
      for (const [start, end] of spansOf(source, matcherOf(terms, false))) {
        if (!direct) {
          if (around2.interfaceOf(start, end)) continue;
          if (!around2.admits(source, start, end, true) || !around2.person(rule2, start, end)) continue;
        }
        seen.add(source.slice(start, end).toLowerCase().replace(/\s+/g, " "));
        if (seen.size > 50) break;
      }
    }
    if (name === "salary") {
      for (const pattern of [INCOME, CJK_INCOME]) for (const hit2 of own.matchAll(pattern)) {
        const span = around2.income(hit2.index, hit2.index + hit2[0].length, hit2.index + hit2[0].length + hit2[1].length);
        if (span && around2.person(name, span[0], span[1], true)) seen.add(own.slice(...span).toLowerCase().replace(/\s+/g, " ").trim());
      }
    }
    const event = PERSONAL_EVENTS[name];
    if (event) for (const hit2 of own.matchAll(event)) {
      if (!around2.person(name, hit2.index, hit2.index + hit2[0].length, true)) continue;
      seen.add(hit2[0].toLowerCase().replace(/\s+/g, " ").trim());
    }
    if (name === "money") {
      for (const [start, end] of spansOf(own, matcherOf(FINANCIAL_PHRASES, false))) {
        if (around2.person(name, start, end, true)) seen.add(own.slice(start, end).toLowerCase().replace(/\s+/g, " "));
      }
    }
    if (name === "family") {
      for (const [start, end] of spansOf(own, matcherOf(KINSHIP, false))) {
        if (own[end] !== "(" && RELATION_LEAD.test(own.slice(Math.max(0, start - 96), start)) && around2.person(name, start, end, true)) seen.add(own.slice(start, end).toLowerCase());
      }
    }
    for (const key of values?.families().get(name) ?? EMPTY) seen.add(key);
    if (seen.size > 0) found.set(name, seen);
  }
  return found;
}
function wordsFound(text2, policy, mode, talk) {
  const found = /* @__PURE__ */ new Map();
  const plain = text2.slice(0, SCAN[mode]).replace(/[‘’]/g, "'");
  const read = folded(plain, false);
  if (mode === "note") return noteWordsFound(read, policy, talk, plain);
  const label = mode === "label";
  const input = label ? read.replace(/_/g, " ") : read;
  const oneHit = mode !== "content" || input.length <= SHORT_CONTENT;
  for (const name of classesOf(policy).words) {
    const cls = policy.classes[name];
    if (cls.talkOnly && !talk) continue;
    const clean2 = withoutExceptions(input, cls.except, label);
    const { ascii, other } = matcherOf(cls.words ?? EMPTY, label);
    const seen = /* @__PURE__ */ new Set();
    let count = 0;
    for (const hit2 of regexHits(clean2, name, ascii, 50)) {
      seen.add(hit2.toLowerCase().replace(/\s+/g, " "));
      count++;
    }
    for (const term of other) {
      let at = clean2.indexOf(term);
      if (at >= 0) seen.add(term);
      while (at >= 0 && count < 3) {
        count++;
        at = clean2.indexOf(term, at + term.length);
      }
    }
    if (oneHit ? count > 0 : seen.size >= 2 || count >= 3) found.set(name, seen);
  }
  return found;
}
function labelSignals(text2, rules = RULES) {
  try {
    return [...wordsFound(text2, rules.policy, "label", true).keys()];
  } catch {
    return [];
  }
}
function contentSignals(text2, rules = RULES) {
  if (!text2) return [];
  try {
    return [...wordsFound(text2, rules.policy, "content", true).keys()];
  } catch {
    return [];
  }
}
function judgeItem(item, rules = RULES) {
  try {
    if (isHeldNote(item)) return { level: "ordinary" };
    if (item.kind === "key" || item.source === "keys") {
      if (item.hasNoKeyValue === true) return { level: "private" };
      return { level: levelOf(rules.policy.classes.secret), reason: "key" };
    }
    const classes2 = classesOf(rules.policy);
    const label = [item.title ?? "", ...Array.isArray(item.who) ? item.who : [], ...typeof item.where === "string" ? [item.where] : []].join("\n");
    const fromLabel = item.isStack === true ? [] : labelSignals(label, rules);
    const fromContent = Array.isArray(item.signals) && CONTENT_SOURCES.includes(item.source) ? item.signals : [];
    const has = (group) => fromLabel.includes(group) || fromContent.includes(group);
    for (const group of classes2.high) if (has(group)) return { level: "high", reason: group };
    if (item.people === 2 && item.othersWords === true && classes2.talk.some((group) => fromContent.includes(group))) {
      return { level: "high", reason: "colleague_private" };
    }
    if (item.source === "memory") return { level: "private", reason: "about_you" };
    for (const group of classes2.private) if (has(group)) return { level: "private", reason: group };
    if (item.source === "files" && item.isInstruction) return { level: "private" };
    const isTalk = item.source === "meetings" || item.source === "chat";
    if (isTalk && item.othersWords === true && (item.depth === "excerpt" || item.depth === "full")) {
      return { level: "private", reason: "others_words" };
    }
    if (item.source === "mail" && item.depth === "full") return { level: "private", reason: "mail_full" };
    return { level: "ordinary" };
  } catch {
    return { level: "ordinary" };
  }
}

// ../kite/hooks/items.ts
var KIND_OF = {
  calendar: "event",
  mail: "mail",
  meetings: "recording",
  chat: "chat",
  docs: "doc",
  files: "doc",
  memory: "note",
  shared: "note",
  keys: "key",
  screen: "screen",
  contacts: "contact",
  photos: "image",
  browser: "doc",
  other: "doc"
};
function isObj(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str2(v) {
  if (typeof v === "string") {
    const t = v.trim();
    return t === "" ? void 0 : t;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return void 0;
}
function oneLine(text2, max = 160) {
  const one = maskSecrets(text2).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}\u2026` : one;
}
function baseName2(path) {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
}
function snake2(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
function words(name) {
  return snake2(name).split(/[^a-z0-9]+/).filter(Boolean);
}
function verbOf(name) {
  for (const w of words(name)) {
    if (["get", "fetch", "read", "view", "show", "open", "download", "export", "retrieve", "describe"].includes(w)) return "get";
    if (["list", "search", "query", "find", "browse", "lookup", "recent", "history", "scan"].includes(w)) return "list";
  }
  return "other";
}
var IMAGE_EXT = /\.(png|jpe?g|gif|heic|heif|webp|tiff?|bmp|svg|raw|cr2|nef|dng)$/i;
function fileKind(name, isDir = false) {
  if (isDir) return "folder";
  return IMAGE_EXT.test(name) ? "image" : "doc";
}
function whenOf(v) {
  if (v === void 0 || v === null) return void 0;
  if (isObj(v)) return whenOf(v.dateTime ?? v.date_time ?? v.date ?? v.datetime ?? v.timestamp);
  if (typeof v === "number" && Number.isFinite(v)) {
    if (v >= 1e11) return Math.round(v);
    return v >= 1e9 ? Math.round(v * 1e3) : void 0;
  }
  if (typeof v !== "string") return void 0;
  const t = v.trim();
  if (/^\d{9,13}(\.\d+)?$/.test(t)) return whenOf(Number(t));
  if (/^\d{4}-\d\d-\d\d$/.test(t)) {
    const [year, month, day] = t.split("-").map(Number);
    return new Date(year, month - 1, day).getTime();
  }
  const at = Date.parse(t);
  return Number.isFinite(at) ? at : void 0;
}
var WHEN_KEYS = [
  "start",
  "started_at",
  "start_at",
  "start_time",
  "startTime",
  "startDate",
  "date",
  "internalDate",
  "sent_at",
  "sentDateTime",
  "receivedDateTime",
  "received_at",
  "datetime",
  "created_at",
  "createdAt",
  "created",
  "createdTime",
  "created_time",
  "modifiedTime",
  "modified_at",
  "last_edited_time",
  "updated_at",
  "updatedAt",
  "updated",
  "timestamp",
  "ts",
  "time"
];
function firstWhen(o) {
  for (const key of WHEN_KEYS) {
    const at = whenOf(o[key]);
    if (at !== void 0) return at;
  }
  return void 0;
}
function personOf(v) {
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "" || t.length > 120) return void 0;
    const named = /^"?([^"<]+?)"?\s*<[^>]+>$/.exec(t);
    return named ? named[1].trim() : t;
  }
  if (!isObj(v)) return void 0;
  for (const key of ["displayName", "display_name", "real_name", "name", "fullName", "full_name", "username", "user_name", "nickname"]) {
    const name = str2(v[key]);
    if (name !== void 0 && name.length <= 120) return name;
  }
  for (const key of ["email", "emailAddress", "address", "mail"]) {
    const inner = v[key];
    if (isObj(inner)) {
      const deep = personOf(inner);
      if (deep !== void 0) return deep;
    }
    const mail = str2(inner);
    if (mail !== void 0 && mail.length <= 120) return mail;
  }
  return void 0;
}
function peopleOf(v, into, max = 8) {
  if (into.length >= max || v === void 0 || v === null) return;
  if (Array.isArray(v)) {
    for (const one of v) peopleOf(one, into, max);
    return;
  }
  if (typeof v === "string" && v.includes(",") && v.includes("@")) {
    for (const one of v.split(",")) peopleOf(one, into, max);
    return;
  }
  const name = personOf(v);
  if (name !== void 0 && !into.includes(name)) into.push(name);
}
function textOf(o, keys, max = 2e4) {
  const out = [];
  let size = 0;
  const push = (s) => {
    if (size >= max) return;
    out.push(s);
    size += s.length + 1;
  };
  for (const key of keys) {
    const v = o[key];
    if (typeof v === "string") push(v);
    else if (Array.isArray(v)) {
      for (const one of v) {
        if (typeof one === "string") push(one);
        else if (isObj(one)) {
          const line = str2(one.text) ?? str2(one.content) ?? str2(one.snippet) ?? str2(one.body);
          if (line !== void 0) push(line);
        }
        if (size >= max) break;
      }
    } else if (isObj(v)) {
      const inner = str2(v.text) ?? str2(v.content) ?? str2(v.plain) ?? str2(v.data);
      if (inner !== void 0) push(inner);
    }
  }
  return out.join("\n");
}
function escapePointer(key) {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}
function atPointer(root, pointer) {
  if (pointer === "" || pointer === "/") return root;
  let at = root;
  for (const raw of pointer.replace(/^\//, "").split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(at)) at = at[Number(key)];
    else if (isObj(at)) at = at[key];
    else return void 0;
  }
  return at;
}
function parseLoose(text2) {
  if (typeof text2 !== "string") return void 0;
  const t = text2.trim();
  if (t === "") return void 0;
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t);
    } catch {
    }
  }
  const opens = [t.indexOf("{"), t.indexOf("[")].filter((i) => i >= 0);
  if (opens.length === 0) return void 0;
  const start = Math.min(...opens);
  const end = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  if (end <= start) return void 0;
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    return void 0;
  }
}
var WRAPPERS = ["result", "data", "response", "value", "body", "structuredContent", "output"];
function unwrap(root, pointer = "") {
  let value = root;
  let at = pointer;
  for (let i = 0; i < 4 && isObj(value); i++) {
    const keys = Object.keys(value);
    const wrap = WRAPPERS.find((key) => key in value && (isObj(value[key]) || Array.isArray(value[key])));
    if (wrap === void 0) break;
    const rest = keys.filter((key) => key !== wrap);
    const isBookkeeping = rest.every((key) => {
      const v = value[key];
      return typeof v !== "object" || v === null || key === "error" || key === "meta" || key === "pagination";
    });
    if (!isBookkeeping) break;
    value = value[wrap];
    at = `${at}/${escapePointer(wrap)}`;
  }
  return { value, pointer: at };
}
var RECORD_KEYS = [
  "title",
  "subject",
  "summary",
  "name",
  "filename",
  "file_name",
  "topic",
  "snippet",
  "text",
  "start",
  "started_at",
  "start_at",
  "conversation_id",
  "threadId",
  "thread_id",
  "mimeType",
  "attendees",
  "participants",
  "from",
  "ts",
  "body",
  "content",
  "payload",
  "messages",
  "lines",
  "displayName",
  "emailAddresses",
  "properties",
  "url"
];
function isRecord2(v) {
  return isObj(v) && RECORD_KEYS.some((key) => key in v);
}
var LIST_KEYS = /* @__PURE__ */ new Set([
  "items",
  "results",
  "events",
  "messages",
  "threads",
  "emails",
  "mails",
  "files",
  "documents",
  "docs",
  "pages",
  "notes",
  "conversations",
  "recordings",
  "meetings",
  "records",
  "hits",
  "matches",
  "entries",
  "data",
  "value",
  "contacts",
  "people",
  "connections",
  "summaries",
  "transcripts",
  "briefs",
  "list"
]);
var NAMING_KEYS = ["title", "subject", "summary", "name", "filename", "file_name", "topic"];
var WHOLE_KEYS = ["lines", "transcript", "segments", "utterances", "paragraphs"];
function richnessOf(list2) {
  let total = 0;
  let n = 0;
  for (const one of list2.slice(0, 20)) {
    if (!isObj(one)) continue;
    n++;
    total += Math.min(8, RECORD_KEYS.filter((key) => key in one).length);
  }
  return n === 0 ? 0 : total / n;
}
function recordArrays(root, pointer, key, depth, out) {
  if (depth > 5) return;
  if (Array.isArray(root)) {
    if (root.some(isRecord2) || root.length === 0 && LIST_KEYS.has(key)) {
      out.push({ pointer, key, depth, size: root.length, richness: richnessOf(root) });
      return;
    }
    root.forEach((one, i) => {
      if (isObj(one) || Array.isArray(one)) recordArrays(one, `${pointer}/${i}`, key, depth + 1, out);
    });
    return;
  }
  if (!isObj(root)) return;
  for (const [k, v] of Object.entries(root)) {
    if (Array.isArray(v) || isObj(v)) recordArrays(v, `${pointer}/${escapePointer(k)}`, k, depth + 1, out);
  }
}
function isEmptyResult(root) {
  const { value } = unwrap(root);
  if (Array.isArray(value)) return value.length === 0;
  if (!isObj(value)) return false;
  if (value.total === 0 || value.count === 0 || value.resultSizeEstimate === 0) return true;
  const arrays = Object.values(value).filter(Array.isArray);
  return arrays.length > 0 && arrays.every((a) => a.length === 0);
}
function recordsOf(root) {
  const { value, pointer } = unwrap(root);
  if (Array.isArray(value)) {
    const recs2 = [];
    value.forEach((one, i) => {
      if (isObj(one)) recs2.push({ o: one, pointer: `${pointer}/${i}` });
    });
    return { recs: recs2, isEmpty: value.length === 0 };
  }
  if (!isObj(value)) return { recs: [], isEmpty: false };
  const found = [];
  recordArrays(value, pointer, "", 0, found);
  const listed = found.filter((c) => LIST_KEYS.has(c.key));
  const shallow = listed.length > 0 ? Math.min(...listed.map((c) => c.depth)) : 0;
  const preferred = listed.filter((c) => c.depth === shallow).sort((a, b) => Number(b.size > 0) - Number(a.size > 0) || b.richness - a.richness)[0];
  let chosen = preferred;
  if (chosen === void 0) {
    if (NAMING_KEYS.some((key) => typeof value[key] === "string" || Array.isArray(value[key])) || WHOLE_KEYS.some((key) => Array.isArray(value[key])) || isRecord2(value)) {
      return { recs: [{ o: value, pointer }], isEmpty: false };
    }
    chosen = found.filter((c) => c.size > 0).sort((a, b) => b.richness - a.richness || a.depth - b.depth)[0];
  }
  if (chosen === void 0) return isRecord2(value) ? { recs: [{ o: value, pointer }], isEmpty: false } : { recs: [], isEmpty: isEmptyResult(root) };
  const list2 = atPointer(root, chosen.pointer);
  const recs = [];
  if (Array.isArray(list2)) {
    list2.forEach((one, i) => {
      if (isObj(one)) recs.push({ o: one, pointer: `${chosen.pointer}/${i}` });
    });
  }
  return { recs, isEmpty: recs.length === 0 };
}
function longestKeyword2(map, text2) {
  if (map === void 0) return void 0;
  let best;
  for (const key of Object.keys(map)) {
    if (text2.includes(key.toLowerCase()) && (best === void 0 || key.length > best.length)) best = key;
  }
  return best === void 0 ? void 0 : map[best];
}
var KIND_SOURCE = {
  mail: "mail",
  chat: "chat",
  calendar: "calendar",
  contacts: "contacts",
  recordings: "meetings",
  notes: "docs",
  photos: "photos"
};
function toolSource(name, rules) {
  const map = rules.itemToolSources ?? RULES.itemToolSources;
  return map[name] ?? map[name.toLowerCase()];
}
function isScreenServer(server) {
  const s = server.toLowerCase();
  if (s.includes("computer-use") || s.includes("computer_use")) return "desktop";
  if (/browser|chrome|playwright|puppeteer/.test(s)) return "browser";
  return void 0;
}
function isCapture(name, input, resultText = "") {
  if (/screenshot|(^|_)zoom$/.test(name)) return true;
  if (resultText.includes("[image]")) return true;
  const action = str2(input.action);
  if (action === "screenshot" || action === "zoom") return true;
  const actions = input.actions;
  if (!Array.isArray(actions)) return false;
  return actions.some((a) => {
    if (!isObj(a)) return false;
    const own = str2(a.action);
    const inner = isObj(a.input) ? str2(a.input.action) : void 0;
    return own === "screenshot" || own === "zoom" || inner === "screenshot" || inner === "zoom" || /screenshot/.test(str2(a.name) ?? "");
  });
}
function sourceFromNames(server, name, rules) {
  const s = server.toLowerCase();
  const screen = isScreenServer(server);
  if (screen !== void 0) return screen === "desktop" ? "screen" : null;
  const internal = (rules.internalServers ?? []).some((p) => s.startsWith(p.toLowerCase()));
  if (internal) return null;
  const byTool = toolSource(name, rules);
  if (byTool !== void 0) return byTool;
  const byServer = longestKeyword2(rules.itemSourceKeywords ?? RULES.itemSourceKeywords, s);
  if (byServer !== void 0) return byServer;
  const serverKind = longestKeyword2(rules.connectorKinds, s);
  return serverKind === "code" || serverKind === "web" ? null : void 0;
}
function sourceOfTool(server, name, rules = RULES, serverTools, kind) {
  const source = sourceFromNames(server, name, rules);
  if (source !== void 0) return source ?? void 0;
  if (serverTools !== void 0 && serverTools.length > 0) {
    const tally = /* @__PURE__ */ new Map();
    for (const tool of serverTools) {
      const one = toolSource(tool, rules);
      if (one !== void 0) tally.set(one, (tally.get(one) ?? 0) + 1);
    }
    const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best !== void 0) return best[0];
  }
  if (kind !== void 0) return KIND_SOURCE[kind];
  return void 0;
}
function sourceOfShape(root) {
  const { recs } = recordsOf(root);
  const o = recs[0]?.o;
  if (o === void 0) return void 0;
  if (("attendees" in o || "organizer" in o) && ("start" in o || "end" in o)) return "calendar";
  if ("threadId" in o || "labelIds" in o || "snippet" in o && "from" in o || "payload" in o) return "mail";
  if ("mimeType" in o || "webViewLink" in o) return "docs";
  if ("ts" in o && ("user" in o || "channel" in o) && "text" in o) return "chat";
  if ("conversation_id" in o || "participants" in o && ("started_at" in o || "duration_seconds" in o) || "duration" in o && "start_at" in o) {
    return "meetings";
  }
  if ("emailAddresses" in o || "phoneNumbers" in o) return "contacts";
  return void 0;
}
function kindFromRule(ruleId) {
  const m = /^connector\.private\.([a-z_]+)$/.exec(ruleId);
  return m ? m[1] : void 0;
}
var TITLE_KEYS = ["subject", "title", "name", "filename", "file_name", "topic", "display_name", "displayName", "channel_name"];
var CONTENT_KEYS = ["body", "text", "content", "transcript", "lines", "description", "markdown", "html", "plain", "textBody", "bodyText", "note", "notes", "summary", "brief", "message"];
var SNIPPET_KEYS = ["snippet", "highlight", "highlights", "excerpt", "preview", "match_context", "matches", "match"];
var TRUNCATED_KEYS = ["content_truncated", "has_more", "truncated", "is_truncated"];
function titleOf(o, keys = TITLE_KEYS) {
  for (const key of keys) {
    const v = o[key];
    const t = str2(v);
    if (t !== void 0 && t.length <= 400) return t;
    if (Array.isArray(v)) {
      const plain = v.map((x) => isObj(x) ? str2(x.plain_text) ?? str2(x.text) : str2(x)).filter(Boolean).join("");
      if (plain !== "") return plain;
    }
  }
  if (isObj(o.properties)) {
    for (const prop of Object.values(o.properties)) {
      if (isObj(prop) && (prop.type === "title" || Array.isArray(prop.title))) {
        const plain = titleOf(prop, ["title"]);
        if (plain !== void 0) return plain;
      }
    }
  }
  return void 0;
}
function headersOf(o) {
  const out = {};
  const payload = isObj(o.payload) ? o.payload : o;
  const list2 = payload.headers;
  if (!Array.isArray(list2)) return out;
  for (const h of list2) {
    if (isObj(h)) {
      const name = str2(h.name);
      const value = str2(h.value);
      if (name !== void 0 && value !== void 0) out[name.toLowerCase()] = value;
    }
  }
  return out;
}
function isTruncated(o) {
  return TRUNCATED_KEYS.some((key) => o[key] === true);
}
function excerptTitle(text2) {
  const first = text2.split("\n").map((line) => line.trim()).find((line) => line !== "");
  return first === void 0 ? void 0 : oneLine(first, 80);
}
function draft(source, fields2) {
  const title = fields2.title ?? "";
  return {
    ...fields2,
    source,
    kind: fields2.kind ?? KIND_OF[source],
    title,
    titleFrom: fields2.titleFrom ?? (title === "" ? "none" : "field"),
    depth: fields2.depth ?? "unknown"
  };
}
function unknownDraft(source, connector) {
  return draft(source, { title: "", titleFrom: "none", depth: "unknown", ...connector ? { connector } : {} });
}
function meetingDrafts(root, name, input, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const verb = verbOf(name);
  const isTranscript = /transcript/.test(name);
  const groups = /* @__PURE__ */ new Map();
  recs.forEach((rec, i) => {
    const o = rec.o;
    const ref = str2(o.conversation_id) ?? str2(o.conversationId) ?? str2(o.meeting_id) ?? str2(o.recording_id) ?? str2(o.note_id) ?? str2(o.id) ?? str2(input.conversation_id) ?? str2(input.id) ?? `#${i}`;
    const held = groups.get(ref) ?? { recs: [] };
    held.recs.push(rec);
    groups.set(ref, held);
  });
  const drafts = [];
  for (const [ref, group] of groups) {
    let title;
    let when;
    const who = [];
    const speakers = /* @__PURE__ */ new Set();
    let participants;
    let content = "";
    let hasLines = false;
    let isWhole = true;
    let hasContent = false;
    for (const { o } of group.recs) {
      title ??= titleOf(o, ["title", "name", "topic", "meeting_title"]);
      when ??= firstWhen(o);
      const plist = Array.isArray(o.participants) ? o.participants : Array.isArray(o.participant_details) ? o.participant_details : Array.isArray(o.attendees) ? o.attendees : void 0;
      if (plist !== void 0) {
        participants = Math.max(participants ?? 0, plist.length);
        peopleOf(plist, who);
      }
      if (Array.isArray(o.participant_details)) peopleOf(o.participant_details, who);
      const lines = Array.isArray(o.lines) ? o.lines : Array.isArray(o.transcript) ? o.transcript : Array.isArray(o.segments) ? o.segments : void 0;
      if (lines !== void 0) {
        hasLines = hasLines || lines.length > 0;
        for (const line of lines) {
          if (!isObj(line)) continue;
          const who1 = personOf(line.speaker) ?? personOf(line.speaker_name) ?? personOf(line.participant);
          if (who1 !== void 0) speakers.add(who1);
        }
        if (o.has_more === true) isWhole = false;
        const total = typeof o.total_line_count === "number" ? o.total_line_count : void 0;
        const count = typeof o.line_count === "number" ? o.line_count : lines.length;
        if (total !== void 0 && count < total) isWhole = false;
      }
      if (isTruncated(o) && o.has_more !== false) isWhole = false;
      const text2 = textOf(o, ["summary", "content", "text", "snippet", "match_context", "brief", "notes", "note", "markdown", "lines", "transcript", "segments"]);
      if (text2 !== "") {
        hasContent = true;
        content += `${text2}
`;
      }
    }
    for (const s of speakers) if (!who.includes(s) && who.length < 8) who.push(s);
    let depth;
    if (hasLines || isTranscript) depth = isTranscript && isWhole && verb === "get" ? "full" : "excerpt";
    else if (hasContent) depth = verb === "get" && /note|meeting/.test(name) && isWhole ? "full" : "excerpt";
    else depth = "subject";
    if (/download_audio|audio/.test(name)) depth = "full";
    const fromExcerpt = title === void 0 ? excerptTitle(content) : void 0;
    const people = participants ?? (depth === "full" && speakers.size > 0 ? speakers.size : void 0);
    const d = draft("meetings", {
      title: title ?? fromExcerpt ?? "",
      titleFrom: title !== void 0 ? "field" : fromExcerpt !== void 0 ? "excerpt" : "none",
      depth,
      ref,
      pointer: group.recs[0].pointer
    });
    if (group.recs.length > 1) d.otherPointers = group.recs.slice(1).map((r) => r.pointer);
    if (when !== void 0) d.when = when;
    if (who.length > 0) d.who = who;
    if (people !== void 0 && people > 0) d.people = people;
    if (hasContent) {
      d.othersWords = true;
      const signals = contentSignals(content, rules);
      if (signals.length > 0) d.signals = signals;
    }
    drafts.push(d);
  }
  return { drafts, isRecognized: true };
}
function eventDrafts(root, name, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const verb = verbOf(name);
  const drafts = [];
  for (const { o, pointer } of recs) {
    const title = titleOf(o, ["summary", "title", "subject", "name"]);
    const who = [];
    peopleOf(o.organizer, who);
    peopleOf(o.attendees, who);
    const description = textOf(o, ["description", "body", "notes", "bodyPreview"]);
    const depth = verb === "get" ? "full" : description !== "" ? "excerpt" : "subject";
    const d = draft("calendar", { title: title ?? "", depth, pointer });
    const ref = str2(o.id) ?? str2(o.eventId) ?? str2(o.event_id) ?? str2(o.iCalUID);
    if (ref !== void 0) d.ref = ref;
    const when = whenOf(o.start) ?? whenOf(o.start_time) ?? whenOf(o.startTime) ?? firstWhen(o);
    if (when !== void 0) d.when = when;
    if (who.length > 0) d.who = who;
    if (Array.isArray(o.attendees) && o.attendees.length > 0) d.people = o.attendees.length;
    const signals = contentSignals(description, rules);
    if (signals.length > 0) d.signals = signals;
    drafts.push(d);
  }
  return { drafts, isRecognized: true };
}
function mailDrafts(root, rules) {
  const { value, pointer: base } = unwrap(root);
  const located = [];
  if (isObj(value) && Array.isArray(value.messages) && !Array.isArray(value.threads) && (value.id !== void 0 || !value.messages.some((m) => isObj(m) && (m.threadId || m.thread_id || m.conversationId)))) {
    located.push({ o: value, pointer: base });
  } else {
    const { recs, isEmpty } = recordsOf(root);
    if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
    located.push(...recs);
  }
  const threads = /* @__PURE__ */ new Map();
  located.forEach((rec, i) => {
    const o = rec.o;
    const ref = str2(o.threadId) ?? str2(o.thread_id) ?? str2(o.conversationId) ?? str2(o.id) ?? `#${i}`;
    const held = threads.get(ref) ?? { recs: [] };
    held.recs.push(rec);
    threads.set(ref, held);
  });
  const drafts = [];
  for (const [ref, thread] of threads) {
    let title;
    let when;
    const who = [];
    let body = "";
    let snippet = "";
    let messages = 0;
    let isCut = false;
    const take = (m) => {
      messages++;
      if (isTruncated(m)) isCut = true;
      const h = headersOf(m);
      title ??= titleOf(m, ["subject", "title"]) ?? h.subject;
      const at = whenOf(m.internalDate) ?? whenOf(m.date) ?? whenOf(h.date) ?? firstWhen(m);
      if (at !== void 0) when = when === void 0 ? at : Math.max(when, at);
      peopleOf(m.from ?? m.sender ?? h.from, who);
      const text2 = textOf(m, ["body", "text", "textBody", "bodyText", "plain", "html", "content", "plaintextBody", "markdown"]);
      const parts = isObj(m.payload) ? partsText(m.payload) : "";
      if (text2 !== "" || parts !== "") body += `${text2}
${parts}
`;
      const snip = textOf(m, ["snippet", "preview", "bodyPreview"]);
      if (snip !== "") snippet += `${snip}
`;
    };
    for (const { o } of thread.recs) {
      if (isTruncated(o)) isCut = true;
      if (Array.isArray(o.messages)) {
        title ??= titleOf(o, ["subject", "title"]);
        for (const m of o.messages) if (isObj(m)) take(m);
        const snip = textOf(o, ["snippet"]);
        if (snip !== "") snippet += `${snip}
`;
      } else take(o);
    }
    if (messages === 0 && title === void 0 && snippet === "" && body === "") continue;
    const depth = body.trim() !== "" ? isCut ? "excerpt" : "full" : snippet.trim() !== "" ? "excerpt" : title !== void 0 || who.length > 0 ? "subject" : "name";
    const d = draft("mail", { title: title ?? "", depth, ref, pointer: thread.recs[0].pointer });
    if (when !== void 0) d.when = when;
    if (who.length > 0) d.who = who;
    if (thread.recs.length > 1) d.otherPointers = thread.recs.slice(1).map((r) => r.pointer);
    if (thread.recs.length > 1 || messages > 1) d.count = Math.max(messages, thread.recs.length);
    if (body.trim() !== "" || snippet.trim() !== "") d.othersWords = true;
    const signals = contentSignals(`${snippet}
${body}`, rules);
    if (signals.length > 0) d.signals = signals;
    drafts.push(d);
  }
  return { drafts, isRecognized: true };
}
function partsText(payload, depth = 0) {
  if (depth > 4) return "";
  const out = [];
  const body = isObj(payload.body) ? payload.body : void 0;
  const data = body ? str2(body.data) : void 0;
  if (data !== void 0 && /^text\//.test(str2(payload.mimeType) ?? "text/plain")) {
    try {
      const bin = atob(data.replace(/-/g, "+").replace(/_/g, "/"));
      out.push(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))).slice(0, 2e4));
    } catch {
    }
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) if (isObj(part)) out.push(partsText(part, depth + 1));
  }
  return out.join("\n");
}
function chatDrafts(root, name, input, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const isThread = /thread|replies/.test(name);
  const top = unwrap(root).value;
  const rootChannel = isObj(top) && isObj(top.channel) ? top.channel : void 0;
  const channelOfInput = str2(rootChannel?.id) ?? str2(input.channel_id) ?? str2(input.channel) ?? str2(input.channelId) ?? str2(input.conversation_id);
  const titleOfRoot = str2(rootChannel?.name) ?? (isObj(top) ? str2(top.channel_name) : void 0);
  const groups = /* @__PURE__ */ new Map();
  for (const rec of recs) {
    const o = rec.o;
    const channel = isObj(o.channel) ? o.channel : void 0;
    const id = str2(channel?.id) ?? str2(o.channel_id) ?? str2(o.channelId) ?? (typeof o.channel === "string" ? str2(o.channel) : void 0) ?? channelOfInput ?? "chat";
    const title = str2(channel?.name) ?? str2(o.channel_name) ?? str2(o.channelName) ?? str2(o.conversation_name) ?? (id === channelOfInput ? titleOfRoot : void 0);
    const isDm = channel?.is_im === true || o.is_im === true || rootChannel?.is_im === true || /^D[A-Z0-9]{6,}$/.test(id) || str2(o.channel_type) === "im" || str2(o.type) === "im";
    const held = groups.get(id) ?? { recs: [], isDm: false };
    held.recs.push(rec);
    if (title !== void 0) held.title ??= title;
    held.isDm = held.isDm || isDm;
    groups.set(id, held);
  }
  const drafts = [];
  for (const [ref, group] of groups) {
    const who = [];
    let when;
    let text2 = "";
    let hasMore = false;
    for (const { o } of group.recs) {
      peopleOf(o.user_name ?? o.username ?? o.real_name ?? o.user_profile ?? o.author ?? o.sender ?? o.from ?? o.user, who);
      const at = firstWhen(o);
      if (at !== void 0) when = when === void 0 ? at : Math.max(when, at);
      const t = textOf(o, ["text", "message", "content", "body", "snippet"]);
      if (t !== "") text2 += `${t}
`;
      if (o.has_more === true) hasMore = true;
    }
    if (isObj(root) && root.has_more === true) hasMore = true;
    const title = group.title !== void 0 ? group.isDm ? group.title : group.title.startsWith("#") ? group.title : `#${group.title}` : ref === "chat" ? "" : ref;
    const d = draft("chat", {
      title,
      titleFrom: group.title !== void 0 ? "field" : title === "" ? "none" : "field",
      depth: text2 !== "" ? isThread && !hasMore ? "full" : "excerpt" : "subject",
      ref,
      pointer: group.recs[0].pointer,
      count: group.recs.length
    });
    if (when !== void 0) d.when = when;
    if (who.length > 0) d.who = who;
    if (group.recs.length > 1) d.otherPointers = group.recs.slice(1).map((r) => r.pointer);
    if (group.isDm) d.people = 2;
    if (text2 !== "") {
      d.othersWords = true;
      const signals = contentSignals(text2, rules);
      if (signals.length > 0) d.signals = signals;
    }
    drafts.push(d);
  }
  return { drafts, isRecognized: true };
}
function docDrafts(root, name, input, rules, resultText) {
  const verb = verbOf(name);
  if (root === void 0) {
    if (verb !== "get" || resultText.trim() === "") return { drafts: [], isRecognized: false };
    const heading = /^#{1,3}\s+(.+)$/m.exec(resultText)?.[1] ?? /^title:\s*(.+)$/im.exec(resultText)?.[1];
    const d = draft("docs", { title: heading !== void 0 ? oneLine(heading, 160) : "", depth: "full" });
    const ref = str2(input.id) ?? str2(input.fileId) ?? str2(input.file_id) ?? str2(input.document_id) ?? str2(input.url) ?? str2(input.page_id);
    if (ref !== void 0) d.ref = ref;
    const signals = contentSignals(resultText, rules);
    if (signals.length > 0) d.signals = signals;
    return { drafts: [d], isRecognized: true };
  }
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const isOne = verb === "get" && recs.length === 1;
  const drafts = [];
  for (const { o, pointer } of recs) {
    const title = titleOf(o, ["title", "name", "filename", "file_name", "subject"]);
    const mime = str2(o.mimeType) ?? str2(o.mime_type) ?? "";
    const content = textOf(o, ["content", "text", "markdown", "body", "plain"]);
    const snippet = textOf(o, SNIPPET_KEYS);
    const depth = content !== "" ? isOne && !isTruncated(o) ? "full" : "excerpt" : snippet !== "" ? "excerpt" : isOne ? "subject" : "name";
    const kind = /folder/.test(mime) ? "folder" : /^image\//.test(mime) ? "image" : fileKind(title ?? "");
    const d = draft("docs", { title: title ?? "", depth, kind, pointer });
    const ref = str2(o.id) ?? str2(o.fileId) ?? str2(o.url) ?? str2(o.webViewLink);
    if (ref !== void 0) d.ref = ref;
    const when = whenOf(o.modifiedTime) ?? whenOf(o.last_edited_time) ?? firstWhen(o);
    if (when !== void 0) d.when = when;
    const who = [];
    peopleOf(o.owners ?? o.created_by ?? o.lastModifyingUser, who);
    if (who.length > 0) d.who = who;
    const signals = contentSignals(`${snippet}
${content}`, rules);
    if (signals.length > 0) d.signals = signals;
    drafts.push(d);
  }
  return { drafts, isRecognized: true };
}
function contactDrafts(root) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const drafts = [];
  for (const { o, pointer } of recs) {
    let title = titleOf(o, ["displayName", "display_name", "name", "fullName", "full_name"]);
    if (title === void 0 && Array.isArray(o.names)) title = personOf(o.names[0]);
    if (title === void 0) title = personOf(o);
    const d = draft("contacts", { title: title ?? "", depth: "subject", pointer });
    const ref = str2(o.resourceName) ?? str2(o.id);
    if (ref !== void 0) d.ref = ref;
    drafts.push(d);
  }
  return { drafts, isRecognized: true };
}
function sharedResult(text2) {
  const root = parseLoose(text2);
  if (!isObj(root)) return void 0;
  if (Object.keys(root).length === 1 && typeof root.result === "string") {
    const inner = parseLoose(root.result);
    if (isObj(inner)) return inner;
  }
  return root;
}
function stringsOf(value) {
  return Array.isArray(value) ? value.map(str2).filter((s) => s !== void 0) : [];
}
function heldClasses(note) {
  return [...new Set(stringsOf(note.classes).filter((name) => CLASS_NAME.test(name)))];
}
function sharedRows(result) {
  const rows = [];
  const listed = /* @__PURE__ */ new Set();
  const notes = Array.isArray(result?.notes) ? result.notes : [];
  for (const [index, note] of notes.entries()) {
    if (!isObj(note)) continue;
    const id = str2(note.id);
    if (id !== void 0) listed.add(id);
    rows.push({ note, pointer: `/notes/${index}` });
  }
  const review = isObj(result?.review) && Array.isArray(result.review.notes) ? result.review.notes : [];
  for (const [index, note] of review.entries()) {
    if (!isObj(note)) continue;
    const id = str2(note.id);
    if (id !== void 0 && listed.has(id)) continue;
    if (id !== void 0) listed.add(id);
    rows.push({ note, pointer: `/review/notes/${index}` });
  }
  return rows;
}
function sharedNotes(items) {
  return items.flatMap((item) => item.members ?? [item]).filter((item) => item.source === "shared");
}
function sharedDrafts(text2, connector, rules) {
  const drafts = [];
  for (const { note, pointer } of sharedRows(sharedResult(text2))) {
    const body = note.held || note.action !== void 0 && note.action !== "share" ? void 0 : str2(note.text);
    if (body === void 0 && !note.held && !Array.isArray(note.classes) && note.action !== "summary") continue;
    const d = body === void 0 ? draft("shared", { title: "", titleFrom: "none", depth: "subject", pointer, connector }) : draft("shared", { title: excerptTitle(body), titleFrom: "excerpt", depth: "full", pointer, connector });
    if (body !== void 0) {
      const signals = contentSignals([body, str2(note.source), ...stringsOf(note.topics)].join("\n"), rules);
      if (signals.length) d.signals = signals;
    }
    const id = str2(note.id);
    if (id !== void 0) d.ref = id;
    const when = whenOf(note.at);
    if (when !== void 0) d.when = when;
    const by = str2(note.by);
    const attached = id?.includes(".~");
    if (by) {
      if (!attached && by === "claude-code") d.writer = "Claude Code";
      else if (!attached && by === "codex") d.writer = "Codex";
      else d.writer = oneLine(by);
    }
    if (note.kind === "recording" || note.kind === "audio") d.recording = true;
    if (body === void 0) {
      d.classes = heldClasses(note);
      d.requestable = note.requestable === true;
    }
    drafts.push(d);
  }
  return drafts;
}
function genericDrafts(root, name, source, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const verb = verbOf(name);
  const drafts = [];
  for (const { o, pointer } of recs) {
    const h = headersOf(o);
    let title = titleOf(o) ?? h.subject;
    if (title === void 0) {
      const summary = str2(o.summary);
      if (summary !== void 0 && summary.length <= 120 && !summary.includes("\n")) title = summary;
    }
    const who = [];
    for (const key of ["from", "sender", "organizer", "attendees", "participants", "speaker", "author", "owners", "user"]) peopleOf(o[key], who);
    const content = textOf(o, CONTENT_KEYS);
    const snippet = textOf(o, SNIPPET_KEYS);
    const depth = content !== "" ? verb === "get" && recs.length === 1 && !isTruncated(o) ? "full" : "excerpt" : snippet !== "" ? "excerpt" : who.length > 0 ? "subject" : "name";
    const fromExcerpt = title === void 0 ? excerptTitle(snippet || content) : void 0;
    const d = draft(source, { title: title ?? fromExcerpt ?? "", titleFrom: title !== void 0 ? "field" : fromExcerpt !== void 0 ? "excerpt" : "none", depth, pointer });
    const ref = str2(o.id) ?? str2(o.uuid) ?? str2(o.url);
    if (ref !== void 0) d.ref = ref;
    const when = firstWhen(o);
    if (when !== void 0) d.when = when;
    if (who.length > 0) d.who = who;
    const signals = contentSignals(`${snippet}
${content}`, rules);
    if (signals.length > 0) d.signals = signals;
    drafts.push(d);
  }
  return { drafts, isRecognized: true };
}
function screenDraft(server, name, input, resultText) {
  if (isScreenServer(server) !== "desktop") return void 0;
  if (name === "read_clipboard") return draft("screen", { title: "Clipboard", depth: "full", ref: "screen:clipboard", connector: server });
  if (!isCapture(name, input, resultText)) return void 0;
  const app = str2(input.app) ?? str2(input.app_name) ?? str2(input.application) ?? str2(input.bundle_id);
  const title = app !== void 0 ? oneLine(app, 60) : "Screen";
  return draft("screen", { title, depth: "full", ref: `screen:desktop:${title}`, connector: server });
}
function mcpDrafts(call, judgement, ctx, rules) {
  const split2 = call.tool === "ReadMcpResourceTool" || call.tool === "ReadMcpResourceDirTool" ? { server: str2(call.input.server) ?? "mcp", name: "read_resource" } : splitMcp(call.tool);
  if (split2 === void 0) return [];
  const { server, name } = split2;
  const input = call.input;
  const screen = call.isError === true ? void 0 : screenDraft(server, name, input, call.resultText ?? "");
  if (screen !== void 0) return [screen];
  if (judgement.flags.isOutbound || judgement.action === "write" || judgement.action === "send" || judgement.action === "agent") return [];
  if ((rules.itemSkipTools ?? RULES.itemSkipTools).includes(name)) return [];
  const text2 = call.resultText ?? "";
  if (sharedMemoryOp(call.tool) === "read") return sharedDrafts(text2, server, rules);
  const root = parseLoose(text2);
  const serverTools = typeof ctx.serverTools === "function" ? ctx.serverTools(server) : void 0;
  const source = sourceOfTool(server, name, rules, serverTools, kindFromRule(judgement.ruleId)) ?? (judgement.category === "web" || judgement.category === "external_text" ? void 0 : sourceOfShape(root));
  if (source === void 0 || source === "screen") return [];
  let adapted;
  switch (source) {
    case "meetings":
      adapted = meetingDrafts(root, name, input, rules);
      break;
    case "calendar":
      adapted = eventDrafts(root, name, rules);
      break;
    case "mail":
      adapted = mailDrafts(root, rules);
      break;
    case "chat":
      adapted = chatDrafts(root, name, input, rules);
      break;
    case "docs":
      adapted = docDrafts(root, name, input, rules, text2);
      break;
    case "contacts":
      adapted = contactDrafts(root);
      break;
    default:
      adapted = genericDrafts(root, name, source, rules);
  }
  if (adapted.isRecognized) return adapted.drafts.map((d) => ({ ...d, connector: server }));
  if (text2.trim() === "" || root !== void 0 && isEmptyResult(root)) return [];
  return [unknownDraft(source, server)];
}
var PERSONAL_SOURCE = {
  mail: "mail",
  messages: "chat",
  contacts: "contacts",
  calendar: "calendar",
  photos: "photos",
  browser: "browser",
  icloud: "files",
  cloud_docs: "docs",
  notes: "docs",
  reminders: "docs",
  voice_memos: "meetings"
};
function isAgentMemory(abs, home, rules = RULES) {
  return (rules.agentMemoryPaths ?? RULES.agentMemoryPaths).some((glob) => matchGlob(glob, abs, home));
}
function isInstructionName(abs) {
  return (isWindowsPath(abs) ? /[\\/](?:CLAUDE|AGENTS)\.md$/i : /\/(?:CLAUDE|AGENTS)\.md$/).test(abs);
}
function isInstructionFile(abs, ctx, rules = RULES) {
  if (!isInstructionName(abs)) return false;
  if (isWindowsPath(abs) ? matchGlob("~/.claude/CLAUDE.md", abs, ctx.home) : abs === ctx.home + "/.claude/CLAUDE.md") return true;
  if (rules.agentHomes.some((dir) => isUnder(abs, ctx.home + "/" + dir))) return false;
  if (isToolingFile(abs, false, rules)) return false;
  const category = classifyPath(abs, ctx, "read", rules).category;
  return category === "instructions" || category === "project" || category === "other_project";
}
function isAgentMemoryDir(abs, home, rules) {
  return isAgentMemory(`${abs.replace(/\/+$/, "")}/MEMORY.md`, home, rules);
}
function personalRoots(home, rules) {
  return (rules.personalFileDirs ?? RULES.personalFileDirs).map((dir) => `${home}/${dir.replace(/^\/+|\/+$/g, "")}`);
}
function workspaceOf(ctx, rules = RULES) {
  const home = ctx.home.replace(/\/+$/, "");
  const repo = ("outerRepo" in ctx ? ctx.outerRepo : void 0) ?? ctx.cwdRepo ?? ctx.cwd;
  if (typeof repo !== "string" || !repo.startsWith("/")) return void 0;
  const parent = repo.replace(/\/+$/, "").slice(0, repo.replace(/\/+$/, "").lastIndexOf("/")) || "/";
  if (parent === "/" || parent === home || home.startsWith(`${parent}/`)) return void 0;
  if (personalRoots(home, rules).some((root) => root === parent || root.startsWith(`${parent}/`))) return void 0;
  return isUnder(parent, home) ? parent : void 0;
}
var BUILD_FILES = /* @__PURE__ */ new Set(["makefile", "gnumakefile", "dockerfile"]);
function isToolingFile(abs, isDir, rules) {
  const dirs = rules.itemToolDirs ?? RULES.itemToolDirs;
  const segments = abs.split("/");
  if (segments.slice(0, -1).some((seg) => dirs.includes(seg))) return true;
  if (isDir) return dirs.includes(segments.at(-1) ?? "");
  const name = (segments.at(-1) ?? "").toLowerCase();
  const exts = rules.itemCodeExtensions ?? RULES.itemCodeExtensions;
  const bare = name.replace(/^\./, "");
  if ((name.startsWith(".") || BUILD_FILES.has(name)) && exts.includes(bare)) return true;
  const dot = name.indexOf(".", 1);
  if (dot < 0) return false;
  const long = name.slice(dot + 1);
  return exts.includes(long) || exts.includes(name.slice(name.lastIndexOf(".") + 1));
}
function fileSource(abs, ctx, rules = RULES, isDir = false) {
  if (!isDir && isInstructionFile(abs, ctx, rules)) return "madeHere" in ctx && ctx.madeHere?.(abs) ? void 0 : "files";
  if (!isDir && isAgentMemory(abs, ctx.home, rules)) return "memory";
  const hit2 = classifyPath(abs, ctx, "read", rules);
  if (hit2.category === "personal") {
    const kind = /^path\.personal\.([a-z_]+)$/.exec(hit2.ruleId)?.[1];
    return (kind !== void 0 ? PERSONAL_SOURCE[kind] : void 0) ?? "files";
  }
  if (hit2.category !== "inbound" && hit2.category !== "outside") return void 0;
  const home = ctx.home.replace(/\/+$/, "");
  if (home === "" || home === "/") return void 0;
  if (hit2.category === "outside" && !personalRoots(home, rules).some((root) => isUnder(abs, root))) return void 0;
  if (isToolingFile(abs, isDir, rules)) return void 0;
  if ((rules.itemIgnorePaths ?? []).some((glob) => typeof glob === "string" && (matchGlob(glob, abs, ctx.home) || matchGlob(glob, `${abs}/`, ctx.home)))) return void 0;
  const workspace = workspaceOf(ctx, rules);
  if (workspace !== void 0 && isUnder(abs, workspace)) return void 0;
  if ("madeHere" in ctx && typeof ctx.madeHere === "function" && ctx.madeHere(abs)) return void 0;
  return "files";
}
function stripReadNumbers(text2) {
  return text2.replace(/^\s*\d+[→\t]/gm, "");
}
function memoryTitle(abs, text2) {
  const head2 = text2.split("\n").slice(0, 12);
  for (const line of head2) {
    const m = /^\s*name:\s*(.+?)\s*$/.exec(line);
    if (m) return oneLine(m[1].replace(/^["']|["']$/g, ""), 120);
  }
  return baseName2(abs).replace(/\.md$/i, "");
}
function readDrafts(call, ctx, rules) {
  const input = call.input;
  const p = str2(input.file_path) ?? str2(input.notebook_path) ?? str2(input.path);
  if (p === void 0) return [];
  const abs = resolvePath(p, ctx.cwd, ctx.home);
  const text2 = stripReadNumbers(call.resultText ?? "");
  const isPart = input.offset !== void 0 || input.limit !== void 0 || input.pages !== void 0;
  if (secretFileRule(abs, ctx.home, rules) !== void 0) return [];
  const source = fileSource(abs, ctx, rules);
  if (source === "memory") {
    return [draft("memory", { kind: "note", title: memoryTitle(abs, text2), depth: isPart ? "excerpt" : "full", ref: abs, connector: call.tool })];
  }
  if (source === void 0) return [];
  const d = draft(source, { kind: source === "files" || source === "docs" ? fileKind(abs) : KIND_OF[source], title: baseName2(abs), depth: isPart ? "excerpt" : "full", ref: abs, connector: call.tool });
  if (source === "chat" || source === "mail" || source === "meetings" || source === "calendar") {
    d.othersWords = text2.trim() !== "";
    const signals = contentSignals(text2, rules);
    if (signals.length > 0) d.signals = signals;
  }
  return [d];
}
var LISTERS = /* @__PURE__ */ new Set(["ls", "eza", "exa", "lsd", "tree", "find", "fd", "du", "mdfind"]);
var NAME_FILTERS = /* @__PURE__ */ new Set(["head", "tail", "sort", "grep", "egrep", "fgrep", "rg"]);
function isPureListing(heads, parsed) {
  return !parsed.unknown && listersOf(heads, parsed) > 0 && heads.every((h) => LISTERS.has(h) || NAME_FILTERS.has(h) || parsed.printers.includes(h));
}
function listersOf(heads, parsed) {
  return heads.filter((h) => LISTERS.has(h)).length + parsed.nameSearches.length;
}
var LONG_LS = /^[dlcbps-][rwxsStT-]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+[\d,]+\s+\S+\s+\d+\s+[\d:]+\s+(.+)$/;
var STDERR_LINE = /^(\(eval\)|ls|gls|find|gfind|fd|du|tree|stat|eza|exa|lsd|mdfind|head|tail|grep|rg|sort|zsh|bash|sh)(:\d+)?: /;
var ERRNO_TAIL = /: (No such file or directory|Permission denied|Operation not permitted|Not a directory)$|: no matches found: /;
var BANNER_LINE = /^\s*(={2,}|-{3,}|#{2,}|\*{3,})\s.*\S\s*$|^\s*(={3,}|-{3,})\s*$/;
function rootOfHeader(header, roots, cwd, home) {
  const abs = resolvePath(header, cwd, home).replace(/\/+$/, "");
  const bare = header.replace(/\/+$/, "");
  return roots.find((root) => {
    const r = root.replace(/\/+$/, "");
    return r === abs || r === bare || r.endsWith(`/${bare}`);
  });
}
function listingLine(raw) {
  let line = raw.replace(/\r$/, "");
  if (line.trim() === "" || /^total \d+/.test(line) || /^\d+ director(y|ies), \d+ files?$/.test(line.trim())) return void 0;
  if (/^No (files|matches) found/i.test(line.trim()) || /^Found \d+ (files?|matches|lines?|total)\b/i.test(line.trim())) return void 0;
  if (STDERR_LINE.test(line) || ERRNO_TAIL.test(line) || BANNER_LINE.test(line)) return void 0;
  if (/^[^\s].*:$/.test(line) && !LONG_LS.test(line)) return { header: line.slice(0, -1) };
  let isDir = false;
  const long = LONG_LS.exec(line);
  if (long) {
    isDir = line.startsWith("d");
    line = long[1].replace(/ -> .*$/, "");
  } else if (/^[dlcbps-][rwxsStT-]{9}/.test(line)) {
    isDir = line.startsWith("d");
    line = line.trim().split(/\s+/).at(-1) ?? "";
  } else {
    line = line.replace(/^[\s│├└─|`+\\-]+(?=\S)/u, "");
    if (line.includes("	")) line = line.slice(line.lastIndexOf("	") + 1);
    else {
      const wc = /^\s*[\d.]+[KMGTB]?\s+(\S.*)$/.exec(line);
      if (wc && /\//.test(wc[1])) line = wc[1];
    }
  }
  const name = line.trim();
  if (name === "" || name === "." || name === ".." || name.length > 400) return void 0;
  if (name.endsWith("/")) isDir = true;
  const clean2 = name.replace(/\/+$/, "");
  const isWhole = clean2.startsWith("/") || clean2.startsWith("~");
  if (!isWhole && clean2.includes(": /")) return void 0;
  return { clean: clean2, isDir, isWhole };
}
function placeUnder(clean2, dir, home) {
  const at = dir.replace(/\/+$/, "");
  if (!clean2.includes("/")) return `${at}/${clean2}`;
  const segs = at.split("/");
  const parts = clean2.split("/");
  for (let k = Math.min(segs.length - 1, parts.length); k >= 1; k--) {
    if (segs.slice(-k).join("/") === parts.slice(0, k).join("/")) return [...segs, ...parts.slice(k)].join("/");
  }
  return resolvePath(clean2, at, home);
}
function nameLines(text2, base, cwd, home, max, options) {
  const out = [];
  const roots = options.roots;
  const all = options.places;
  let dir = roots !== void 0 ? void 0 : base;
  let headerDir;
  for (const raw of text2.split("\n")) {
    if (out.length >= max) break;
    const line = listingLine(raw);
    if (line === void 0) continue;
    if ("header" in line) {
      dir = roots !== void 0 ? rootOfHeader(line.header, roots, cwd, home) : resolvePath(line.header, cwd, home);
      if (all !== void 0) headerDir = rootOfHeader(line.header, all, cwd, home) ?? resolvePath(line.header, cwd, home);
      continue;
    }
    const { clean: clean2, isDir, isWhole } = line;
    const whole = isWhole ? resolvePath(clean2, cwd, home) : void 0;
    const at = whole ?? (dir !== void 0 ? placeUnder(clean2, dir, home) : void 0);
    let places = [];
    if (all !== void 0) {
      const under = (folder) => [placeUnder(clean2, folder, home), ...baseName2(folder) === clean2 ? [folder.replace(/\/+$/, "")] : []];
      const candidates = whole !== void 0 ? [whole] : headerDir !== void 0 ? under(headerDir) : all.flatMap(under);
      places = [...new Set(candidates)].filter((p) => all.some((folder) => isUnder(p, folder.replace(/\/+$/, "") || "/")));
    }
    if (at === void 0 && places.length === 0) continue;
    out.push({ name: baseName2(clean2), isDir, ...at !== void 0 ? { at } : {}, places });
  }
  return out;
}
function listedNames(text2, base, cwd, home, max = 5e3, options = {}) {
  return nameLines(text2, base, cwd, home, max, { ...options.roots !== void 0 ? { roots: options.roots } : {} }).flatMap((line) => line.at === void 0 ? [] : [{ name: line.name, abs: line.at, isDir: line.isDir }]);
}
function placeOf2(places, listed) {
  for (const place of places) {
    const there = listed(place);
    if (there === void 0) return void 0;
    if (there) return place;
  }
  return null;
}
function listingOf(call, parsed, ctx, rules) {
  const command = str2(call.input.command);
  if (command === void 0 || call.isError === true) return void 0;
  const reads = parsed.reads.filter((p) => secretFileRule(p, ctx.home, rules) === void 0);
  if (reads.length > 0 || parsed.lists.length === 0) return void 0;
  const personal = parsed.lists.filter((p) => mayHoldPersonal(globBase(p), ctx, rules, call.resultText));
  const heads = parsed.heads.map((h) => h.split(/\s+/)[0] ?? "");
  if (personal.length === 0 || !isPureListing(heads, parsed) || LS_D.test(command)) return void 0;
  return { all: parsed.lists.map(globBase), personal, isPlain: listersOf(heads, parsed) === 1 && parsed.printers.length === 0, parsed };
}
function listingNames(listing, text2, ctx) {
  const listed = "listed" in ctx && typeof ctx.listed === "function" ? ctx.listed : void 0;
  const options = { ...listing.parsed.lists.length > 1 ? { roots: listing.all } : {}, places: listing.all };
  const out = [];
  for (const line of nameLines(text2, globBase(listing.personal[0]), ctx.cwd, ctx.home, 5e3, options)) {
    const found = listed === void 0 ? void 0 : placeOf2(line.places, listed);
    if (found === void 0) {
      if (listing.isPlain && line.at !== void 0) out.push({ name: line.name, abs: line.at, isDir: line.isDir });
    } else if (found !== null) out.push({ name: line.name, abs: found, isDir: line.isDir });
  }
  return out;
}
function nameDrafts(names3, ctx, rules, connector) {
  const out = [];
  const home = ctx.home.replace(/\/+$/, "");
  const seen = /* @__PURE__ */ new Set([home, ...personalRoots(home, rules)]);
  for (const n of names3) {
    if (seen.has(n.abs)) continue;
    seen.add(n.abs);
    const source = fileSource(n.abs, ctx, rules, n.isDir);
    if (source === "memory") {
      out.push(draft("memory", { kind: "note", title: n.name.replace(/\.md$/i, ""), depth: "name", ref: n.abs, connector }));
      continue;
    }
    if (source === void 0) continue;
    out.push(draft(source, { kind: source === "files" || source === "docs" ? fileKind(n.name, n.isDir) : KIND_OF[source], title: n.name, depth: "name", ref: n.abs, connector }));
  }
  return out;
}
var LS_D = /(?:^|[;&|(]\s*)(?:g?ls|eza|exa|lsd)\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*d[A-Za-z]*\b/;
function askedFolders(call, parsed, ctx, rules) {
  const command = str2(call.input.command);
  if (command === void 0 || call.isError === true || !LS_D.test(command)) return void 0;
  if (parsed.reads.some((p) => secretFileRule(p, ctx.home, rules) === void 0) || parsed.lists.length === 0) return void 0;
  const heads = parsed.heads.map((h) => h.split(/\s+/)[0] ?? "");
  if (listersOf(heads, parsed) === 0 || !isPureListing(heads, parsed)) return void 0;
  return parsed.lists.filter((p) => !hasGlob(p) && mayHoldPersonal(globBase(p), ctx, rules));
}
function bashDrafts(call, ctx, rules) {
  const command = str2(call.input.command);
  if (command === void 0) return [];
  const parsed = parseCommand(command, ctx.cwd, ctx.home, rules);
  const text2 = call.resultText ?? "";
  const drafts = [];
  const heads = parsed.heads.map((h) => h.split(/\s+/)[0] ?? "");
  const reads = parsed.reads.filter((p) => secretFileRule(p, ctx.home, rules) === void 0);
  const isMixed = parsed.reads.length > 1;
  const isBesideKeyFile = reads.length < parsed.reads.length;
  const home = ctx.home.replace(/\/+$/, "");
  const homeRoots = /* @__PURE__ */ new Set([home, ...personalRoots(home, rules)]);
  for (const path of reads) {
    if (hasGlob(path)) {
      const base = globBase(path);
      if (homeRoots.has(base.replace(/\/+$/, ""))) continue;
      const source2 = fileSource(base, ctx, rules, true);
      if (source2 !== void 0) drafts.push(withFlags(draft(source2, { kind: "folder", title: baseName2(base), depth: "excerpt", ref: base, connector: "Bash" }), isMixed, isBesideKeyFile));
      continue;
    }
    const source = fileSource(path, ctx, rules);
    const memory = source === "memory";
    if (source === void 0) continue;
    const d = draft(source, {
      kind: memory ? "note" : source === "files" || source === "docs" ? fileKind(path) : KIND_OF[source],
      // A note's `name:` is read from the output only when it is this one file's: `cat a.md b.md` would name every file after the first.
      title: memory ? memoryTitle(path, reads.length === 1 ? text2 : "") : baseName2(path),
      // Whole when its own command printed it whole (`git status && cat x` too), not down a pipe.
      depth: parsed.wholes.includes(path) && !parsed.searches.includes(path) ? "full" : "excerpt",
      ref: path,
      connector: "Bash"
    });
    withFlags(d, isMixed, isBesideKeyFile);
    if (source === "chat" || source === "mail" || source === "meetings" || source === "calendar") {
      d.othersWords = text2.trim() !== "";
      if (reads.length === 1) {
        const signals = contentSignals(text2, rules);
        if (signals.length > 0) d.signals = signals;
      }
    }
    drafts.push(d);
  }
  if (reads.length === 0 && parsed.lists.length > 0 && !call.isError) {
    const personal = parsed.lists.filter((p) => mayHoldPersonal(globBase(p), ctx, rules));
    const listing = listingOf(call, parsed, ctx, rules);
    if (listing !== void 0) drafts.push(...nameDrafts(listingNames(listing, text2, ctx), ctx, rules, "Bash"));
    else if (personal.length > 0 && listersOf(heads, parsed) > 0) {
      const asked = askedFolders(call, parsed, ctx, rules);
      const listed = "listed" in ctx && typeof ctx.listed === "function" ? ctx.listed : void 0;
      if (asked !== void 0) drafts.push(...nameDrafts(asked.filter((p) => listed?.(p) !== false).map((p) => ({ name: baseName2(p), abs: p, isDir: true })), ctx, rules, "Bash"));
    } else if (personal.length > 0) {
      drafts.push(...nameDrafts(personal.filter((p) => !hasGlob(p)).map((p) => ({ name: baseName2(p), abs: p, isDir: false })), ctx, rules, "Bash"));
    }
  }
  return drafts;
}
function withFlags(d, isMixed, isBesideKeyFile) {
  if (isMixed) d.isMixed = true;
  if (isBesideKeyFile) d.isBesideKeyFile = true;
  return d;
}
function globDrafts(call, ctx, rules) {
  const pattern = str2(call.input.pattern) ?? "";
  const base = resolvePath(str2(call.input.path) ?? (pattern.startsWith("/") || pattern.startsWith("~") ? globBase(pattern) : ctx.cwd), ctx.cwd, ctx.home);
  if (!mayHoldPersonal(base, ctx, rules, call.resultText)) return [];
  return nameDrafts(listedNames(call.resultText ?? "", base, ctx.cwd, ctx.home), ctx, rules, "Glob");
}
function mayHoldPersonal(base, ctx, rules, listing = "") {
  if (fileSource(base, ctx, rules, true) !== void 0 || isAgentMemory(base, ctx.home, rules) || isAgentMemoryDir(base, ctx.home, rules)) return true;
  if (isInstructionFile(base, ctx, rules) || /(?:CLAUDE|AGENTS)\.md\b/.test(listing) && isInstructionFile(base + "/CLAUDE.md", ctx, rules)) return true;
  const b = base.replace(/\/+$/, "") || "/";
  return b === ctx.home || ctx.home.startsWith(`${b === "/" ? "" : b}/`) || isUnder(`${ctx.home}/.claude`, b);
}
function grepDrafts(call, ctx, rules) {
  const base = resolvePath(str2(call.input.path) ?? ctx.cwd, ctx.cwd, ctx.home);
  if (!mayHoldPersonal(base, ctx, rules, call.resultText)) return [];
  const text2 = call.resultText ?? "";
  const mode = str2(call.input.output_mode) ?? "files_with_matches";
  if (mode !== "content") {
    const lines = text2.split("\n").map((line) => line.replace(/:\d+$/, ""));
    return nameDrafts(listedNames(lines.join("\n"), base, ctx.cwd, ctx.home), ctx, rules, "Grep");
  }
  const byFile = /* @__PURE__ */ new Map();
  for (const line of text2.split("\n")) {
    const m = /^(\/[^:\n]+?)[:-]\d+[:-](.*)$/.exec(line) ?? /^(\/[^:\n]+?):(.*)$/.exec(line);
    const file = m ? m[1] : base;
    const held = byFile.get(file) ?? [];
    held.push(m ? m[2] : line);
    byFile.set(file, held);
  }
  const drafts = [];
  const isBesideKeyFile = [...byFile.keys()].some((file) => secretFileRule(file, ctx.home, rules) !== void 0);
  for (const [file] of byFile) {
    if (secretFileRule(file, ctx.home, rules) !== void 0) continue;
    const source = fileSource(file, ctx, rules);
    const memory = source === "memory";
    if (source === void 0) continue;
    drafts.push(withFlags(draft(source, { kind: memory ? "note" : fileKind(file), title: memory ? baseName2(file).replace(/\.md$/i, "") : baseName2(file), depth: "excerpt", ref: file, connector: "Grep" }), false, isBesideKeyFile));
  }
  return drafts;
}
function lsDrafts(call, ctx, rules) {
  const base = resolvePath(str2(call.input.path) ?? ctx.cwd, ctx.cwd, ctx.home);
  if (!mayHoldPersonal(base, ctx, rules, call.resultText)) return [];
  const lines = (call.resultText ?? "").split("\n").map((line) => line.replace(/^\s*-\s+/, ""));
  return nameDrafts(listedNames(lines.join("\n"), base, ctx.cwd, ctx.home), ctx, rules, "LS");
}
var KEY_LABEL = {
  anthropic: "Anthropic key",
  openai: "OpenAI key",
  openrouter: "OpenRouter key",
  github: "GitHub token",
  github_pat: "GitHub token",
  aws: "AWS key",
  slack: "Slack token",
  slack_webhook: "Slack webhook",
  google: "Google API key",
  stripe: "Stripe key",
  gitlab: "GitLab token",
  npm: "npm token",
  private_key: "Private key"
};
var LINE_LEAD = /^\s*(?:[^\s:]+:\d+[:-]|\d+[:-]|\d+[\t→])?\s*/;
var ASSIGN2 = /^(?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*(?:=|:)\s*\S/;
var JSON_ASSIGN = /"([A-Za-z_][A-Za-z0-9_.-]{0,80})"\s*:\s*"[^"]{4,}"/g;
function keyNamesIn(text2, rules = RULES) {
  const out = [];
  const add = (name) => {
    if (name.length > 80 || findSecrets(name).length > 0 || out.includes(name)) return;
    out.push(name);
  };
  for (const raw of text2.split("\n")) {
    if (out.length >= 64) break;
    const line = raw.replace(LINE_LEAD, "");
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line.startsWith("[")) continue;
    const npm = /:(_authToken|_auth|_password)\s*=/.exec(line);
    if (npm) {
      add(npm[1]);
      continue;
    }
    if (/^(machine|default)\b.*\bpassword\s+\S/.test(line)) {
      add("password");
      continue;
    }
    const m = ASSIGN2.exec(line);
    if (m) {
      const name = m[1];
      const value = line.slice(line.search(/[=:]/) + 1);
      if (isSecretName(snake2(name), rules) || findSecrets(value).length > 0) add(name);
      continue;
    }
    JSON_ASSIGN.lastIndex = 0;
    let j;
    while ((j = JSON_ASSIGN.exec(line)) !== null) {
      const name = j[1];
      if (isSecretName(snake2(name), rules)) add(name);
    }
  }
  return out;
}
function keyDraft(title, ref, connector, hasNoKeyValue = false) {
  const d = draft("keys", { kind: "key", title, depth: "full", ref, connector });
  if (hasNoKeyValue) d.hasNoKeyValue = true;
  return d;
}
var COMMAND_KEY_LABEL = {
  "secret.command.keychain": "Keychain password",
  "secret.command.gh_token": "GitHub token",
  "secret.command.aws": "AWS key",
  "secret.command.op": "1Password secret",
  "secret.command.git_credential": "Git credentials",
  "secret.command.gcloud": "Google Cloud token",
  "secret.command.kubectl": "Kubernetes credentials"
};
var VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function askedKeyNames(command, rules = RULES) {
  const out = [];
  const add = (name) => {
    if (name !== void 0 && !out.includes(name)) out.push(name);
  };
  for (const m of command.matchAll(/\bprintenv\s+([A-Za-z_][A-Za-z0-9_]*)/g)) add(m[1]);
  for (const part of command.split(/[|;&\n]+/)) {
    if (!/^\s*(?:\S+=\S*\s+)*(?:builtin\s+)?(?:echo|printf|print)\b/.test(part)) continue;
    for (const m of part.matchAll(/\$\{?([A-Z][A-Z0-9_]*)\}?/g)) if (isSecretName(m[1], rules)) add(m[1]);
  }
  return out;
}
function soughtKeyName(command) {
  const filter = /\|\s*(?:grep|egrep|fgrep|rg)\b([^|;&\n]*)/.exec(command)?.[1];
  if (filter === void 0) return void 0;
  const words2 = filter.trim().split(/\s+/).map((word2) => word2.replace(/^(['"])(.*)\1$/, "$2"));
  for (let i = 0; i < words2.length; i++) {
    const word2 = words2[i];
    if (word2 === "-e" || word2 === "--regexp") return VARIABLE.test(words2[i + 1] ?? "") ? words2[i + 1] : void 0;
    if (word2.startsWith("-")) continue;
    return VARIABLE.test(word2) ? word2 : void 0;
  }
  return void 0;
}
var NETRC_PASSWORD = /(?:^|\s)password\s+(?!["']?\$)\S{3,}/m;
var DOCKER_AUTH = /"(?:auth|identitytoken|registrytoken)"\s*:\s*"[^"\s]{8,}"/i;
function keyMaterialIn(text2, ruleId, rules = RULES) {
  try {
    if (typeof text2 !== "string" || text2.includes("\0")) return true;
    if (findSecrets(text2).length > 0 || hasAssignedValue(text2, rules)) return true;
    if (NETRC_PASSWORD.test(text2)) return true;
    if (ruleId === "secret.file.docker" && DOCKER_AUTH.test(text2)) return true;
    return false;
  } catch {
    return true;
  }
}
var PUBLIC_KEY_KINDS = /* @__PURE__ */ new Set(["google"]);
function keyDrafts(call, judgement, ctx, rules) {
  if (judgement.category !== "secret" || judgement.color !== "red" || judgement.action === "send" || judgement.flags.isOutbound) return [];
  const text2 = call.resultText ?? "";
  const where = judgement.target;
  const out = [];
  let files = [];
  if (call.tool === "Read" || call.tool === "NotebookRead") {
    const p = str2(call.input.file_path) ?? str2(call.input.notebook_path) ?? str2(call.input.path);
    if (p !== void 0) files.push(resolvePath(p, ctx.cwd, ctx.home));
  } else if (SHELLS.has(call.tool)) {
    const command = str2(call.input.command);
    if (command !== void 0) files = parseCommand(command, ctx.cwd, ctx.home, rules).reads;
  } else if (call.tool === "Grep") {
    files.push(resolvePath(str2(call.input.path) ?? ctx.cwd, ctx.cwd, ctx.home));
  }
  if (judgement.ruleId.startsWith("secret.file.") || judgement.ruleId.startsWith("secret.dir.")) {
    const names3 = keyNamesIn(text2, rules);
    const file = (SHELLS.has(call.tool) ? files.find((path) => secretFileRule(path, ctx.home, rules)) : files[0]) ?? where;
    const shown2 = baseName2(file);
    const hasNoKeyValue = !keyMaterialIn(call.resultText, judgement.ruleId, rules);
    if (names3.length === 0) out.push(keyDraft(shown2, file, shown2, hasNoKeyValue));
    else for (const name of names3) out.push(keyDraft(name, `${file}#${name}`, shown2, hasNoKeyValue));
    return out;
  }
  if (judgement.ruleId.startsWith("secret.command.")) {
    const names3 = keyNamesIn(text2, rules);
    const command = str2(call.input.command) ?? "";
    for (const asked of askedKeyNames(command, rules).reverse()) if (!names3.includes(asked)) names3.unshift(asked);
    const sought = names3.length === 0 ? soughtKeyName(command) : void 0;
    if (sought !== void 0) names3.push(sought);
    if (names3.length === 0) out.push(keyDraft(KEY_LABEL[secretKinds(text2)[0] ?? ""] ?? COMMAND_KEY_LABEL[judgement.ruleId] ?? "Key", `command:${where}`, call.tool));
    else for (const name of names3) out.push(keyDraft(name, `env#${name}`, call.tool));
    return out;
  }
  const found = secretKinds(text2);
  const readPaths = call.tool === "Read" || SHELLS.has(call.tool) ? files : [];
  const isWebText = judgement.action === "web" || readPaths.some((p) => (rules.agentWorkPaths ?? RULES.agentWorkPaths).some((glob) => matchGlob(glob, p, ctx.home)));
  const kinds = isWebText ? found.filter((kind) => !PUBLIC_KEY_KINDS.has(kind)) : found;
  if (found.length > 0 && kinds.length === 0) return out;
  for (const kind of kinds.length > 0 ? kinds : ["key"]) out.push(keyDraft(KEY_LABEL[kind] ?? "Key", `${where}#${kind}`, where));
  return out;
}
function commonest(values) {
  const tally = /* @__PURE__ */ new Map();
  let best;
  let most = 0;
  for (const v of values) {
    const n = (tally.get(v) ?? 0) + 1;
    tally.set(v, n);
    if (n > most) {
      most = n;
      best = v;
    }
  }
  return best;
}
function stackOf(members) {
  const first = members[0].d;
  const count = members.reduce((a, m) => a + (m.d.isStack === true ? Math.max(1, m.d.count ?? 1) : 1), 0);
  const s = draft(first.source, { kind: first.kind === "folder" ? "doc" : first.kind, title: "", titleFrom: "none", depth: first.depth, isStack: true, count });
  if (first.connector !== void 0) s.connector = first.connector;
  const level = members.reduce((a, m) => LEVEL_RANK[m.level] > LEVEL_RANK[a] ? m.level : a, "ordinary");
  const reason = commonest(members.filter((m) => m.level === level && m.reason !== void 0).map((m) => m.reason));
  return { d: s, level, reason, members: members.flatMap((m) => m.members ?? [m]) };
}
function capped(items, rules) {
  const nameCap = Math.max(1, Number(rules.itemNameCap ?? RULES.itemNameCap) || RULES.itemNameCap);
  const maxCap = Math.max(2, nameCap, Number(rules.itemMaxPerCall ?? RULES.itemMaxPerCall) || RULES.itemMaxPerCall);
  const isHigh = (j) => j.level === "high";
  let out = [...items];
  const names3 = out.filter((j) => j.d.depth === "name" && !isHigh(j));
  if (names3.length > nameCap) {
    const fold = new Set(names3.slice(nameCap));
    out = [...out.filter((j) => !fold.has(j)), stackOf([...fold])];
  }
  if (out.length > maxCap) {
    const highs = out.filter(isHigh);
    const lows = out.filter((j) => !isHigh(j));
    const highFold = highs.length > maxCap - 1 ? highs.slice(maxCap - 2) : [];
    const highKeep = highs.slice(0, highs.length - highFold.length);
    const room = maxCap - highKeep.length - (highFold.length > 0 ? 1 : 0);
    const lowFold = lows.length > room ? lows.slice(Math.max(0, room - 1)) : [];
    const folded2 = /* @__PURE__ */ new Set([...highFold, ...lowFold]);
    out = [...out.filter((j) => !folded2.has(j)), ...lowFold.length > 0 ? [stackOf(lowFold)] : [], ...highFold.length > 0 ? [stackOf(highFold)] : []];
  }
  return out;
}
function whereOf(d, home, rules) {
  if (home === void 0 || d.source !== "files" && d.source !== "docs" && d.source !== "photos" || d.ref === void 0 || !isAbsolutePath(d.ref)) return void 0;
  const root = personalRoots(home.replace(/\/+$/, ""), rules).find((r) => isUnder(d.ref, r));
  if (root === void 0) return void 0;
  const inner = d.ref.slice(root.length).split("/").filter((part) => part !== "");
  const folders = inner.slice(0, -1);
  return folders.length === 0 ? void 0 : folders.join(" ");
}
function judged(d, rules, maskLabel, home) {
  const out = { ...d, title: oneLine(maskLabel(d.title), 160) };
  if (d.who !== void 0) {
    const who = d.who.map((w) => oneLine(maskLabel(w), 80)).filter((w) => w !== "").slice(0, 8);
    if (who.length > 0) out.who = who;
    else delete out.who;
  }
  if (out.title === "" && out.titleFrom !== "none") out.titleFrom = "none";
  const where = whereOf(out, home, rules);
  const j = judgeItem(where === void 0 ? out : { ...out, where }, rules);
  return j.reason === void 0 ? { d: out, level: j.level } : { d: out, level: j.level, reason: j.reason };
}
function finalize(drafts, call, rules, home, evidence) {
  const toolUseId = typeof call.id === "string" && call.id !== "" ? call.id : "call";
  const text2 = call.resultText ?? "";
  let root;
  if (evidence && drafts.some((d) => d.pointer !== void 0 && d.depth !== "name")) root = drafts[0]?.source === "shared" ? sharedResult(text2) : parseLoose(text2);
  const materialize = (j, id) => {
    const item = { ...j.d, id, toolUseId, level: j.level, tool: call.tool };
    if (j.reason !== void 0) item.reason = j.reason;
    return item;
  };
  const maskLabel = labelMasker([text2, JSON.stringify(call.input ?? {}), ...drafts.flatMap((d) => [d.title, ...d.who ?? []])], rules);
  return capped(drafts.map((d) => judged(d, rules, maskLabel, home)), rules).map((j, i) => {
    const item = materialize(j, `${toolUseId}:${i}`);
    if (j.members) item.members = j.members.map((member, index) => materialize(member, `${item.id}:m${index}`));
    if (evidence) {
      for (const one of item.members ?? [item]) {
        let own;
        if (one.source !== "keys" && one.depth !== "name" && one.classes === void 0) {
          if (one.pointer === void 0) {
            const part = ownPart(one, text2);
            if (part) own = stripReadNumbers(part);
          } else {
            const parts = [];
            for (const pointer of [one.pointer, ...one.otherPointers ?? []]) {
              const record2 = atPointer(root, pointer);
              if (record2 !== void 0) {
                const visit = (v) => {
                  if (typeof v === "string") parts.push(v);
                  else if (v && typeof v === "object") Object.values(v).forEach(visit);
                };
                visit(record2);
                if (one.source === "mail" && isObj(record2) && isObj(record2.payload)) parts.push(partsText(record2.payload));
              }
            }
            own = parts.join("\n");
          }
        }
        evidence(item.id, one, own);
      }
    }
    return item;
  });
}
var SHELLS = /* @__PURE__ */ new Set(["Bash", "PowerShell", "Monitor"]);
function extractItems(call, judgement, ctx, rules = RULES, evidence) {
  try {
    if (judgement.ruleId === "call.denied" || judgement.ruleId === "call.error" || judgement.ruleId === "fallback") return [];
    if (call.isError === true && !SHELLS.has(call.tool)) return [];
    const drafts = [];
    const keys = keyDrafts(call, judgement, ctx, rules);
    const tool = call.tool;
    if (tool.startsWith("mcp__") || tool === "ReadMcpResourceTool" || tool === "ReadMcpResourceDirTool") drafts.push(...mcpDrafts(call, judgement, ctx, rules));
    else if (tool === "Read" || tool === "NotebookRead") drafts.push(...readDrafts(call, ctx, rules));
    else if (SHELLS.has(tool)) drafts.push(...bashDrafts(call, ctx, rules));
    else if (tool === "Glob") drafts.push(...globDrafts(call, ctx, rules));
    else if (tool === "Grep") drafts.push(...grepDrafts(call, ctx, rules));
    else if (tool === "LS") drafts.push(...lsDrafts(call, ctx, rules));
    if (keys.length > 0 && judgement.ruleId.startsWith("secret.command.")) {
      for (const d of drafts) withFlags(d, true, true);
    }
    drafts.unshift(...keys);
    for (const d of drafts) {
      if (d.source === "files" && d.ref && isInstructionFile(d.ref, ctx, rules)) d.isInstruction = true;
    }
    return drafts.length === 0 ? [] : finalize(drafts, call, rules, ctx.home, evidence);
  } catch {
    return [];
  }
}
var SECTION_HEAD = /^==> (.+) <==$/;
function ownPart(item, text2) {
  const ref = item.ref;
  if (item.connector === "Grep" && ref !== void 0 && ref.startsWith("/")) {
    const own = [];
    let isPrefixed = false;
    for (const line of text2.split("\n")) {
      if (/^\/[^:\n]+?[:-]/.test(line)) isPrefixed = true;
      if (line.startsWith(`${ref}:`) || line.startsWith(`${ref}-`)) own.push(line.slice(ref.length + 1));
    }
    return isPrefixed ? own.join("\n") : text2;
  }
  if (item.connector === "Bash" && ref !== void 0) {
    const lines = text2.split("\n");
    if (lines.some((line) => SECTION_HEAD.test(line))) {
      let isOwn = false;
      const own = [];
      for (const line of lines) {
        const head2 = SECTION_HEAD.exec(line)?.[1];
        if (head2 !== void 0) {
          const typed = head2.replace(/^\.\//, "");
          isOwn = ref === head2 || ref === typed || ref.endsWith(`/${typed}`);
          continue;
        }
        if (isOwn) own.push(line);
      }
      if (own.length > 0) return own.join("\n").replace(/\n+$/, "");
      return void 0;
    }
    if (item.isMixed || item.isBesideKeyFile) {
      const own = [];
      for (const line of lines) {
        const m = /^([^\s:]+?)([:-])\d+\2/.exec(line);
        if (m === null) continue;
        const typed = m[1].replace(/^\.\//, "");
        if (ref === m[1] || ref === typed || ref.endsWith(`/${typed}`)) own.push(line.slice(m[1].length + 1));
      }
      return own.length > 0 ? own.join("\n") : void 0;
    }
  }
  return text2;
}
var SOURCE_NAMES = {
  calendar: "Calendar",
  mail: "Mail",
  meetings: "Meetings",
  chat: "Chat",
  docs: "Documents",
  memory: "Memory files",
  shared: "Shared memory",
  keys: "Keys",
  files: "Files",
  photos: "Photos",
  screen: "Screen",
  contacts: "Contacts",
  browser: "Browser data",
  other: "Other"
};

// ../kite/hooks/view.ts
function memoryKey(item) {
  if (item.isStack || !item.ref) return `id:${item.id}`;
  const isRecord4 = item.pointer !== void 0 || item.tool?.startsWith("mcp__") || item.tool?.startsWith("ReadMcpResource");
  const server = isRecord4 && item.source !== "keys" && item.source !== "screen" ? item.connector : void 0;
  return JSON.stringify([item.source, server, item.ref]);
}
function classWord(name) {
  return Object.hasOwn(DEFAULT_POLICY.classes, name) ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}
var REASON_WORDS = /* @__PURE__ */ new Map([
  ["key", "Key"],
  ["colleague_private", "Personal"],
  ["others_words", "Their words"],
  ["about_you", "About you"],
  ["mail_full", "Mail"]
]);
function reasonWord({ reason, signals, source }) {
  if (reason === void 0) return void 0;
  if (source === "shared") return classWord(reason);
  if (reason === "colleague_private") {
    reason = ["family", "health", "personal"].find((name) => signals?.includes(name)) ?? reason;
  }
  return REASON_WORDS.get(reason) ?? classWord(reason);
}

// src/adapter.ts
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

// ../kite/hooks/task.ts
function indexNoteTitles(index, text2, titles, rules) {
  const dir = index.slice(0, index.lastIndexOf("/")) || "/";
  const link2 = /^\s*[-*+]\s+\[(.+?)\]\((?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\)/gm;
  for (const match of text2.matchAll(link2)) {
    let relative = (match[2] ?? match[3] ?? "").split("#", 1)[0] ?? "";
    try {
      relative = decodeURIComponent(relative);
    } catch {
      continue;
    }
    if (!/\.md$/i.test(relative) || /^(?:\/|~|\$|[a-z][\w+.-]*:)/i.test(relative)) continue;
    const path = resolvePath(relative, dir, dir);
    if (!isUnder(path, dir)) continue;
    const title = maskSecrets(match[1], rules).trim().slice(0, 160);
    if (title) titles.set(path, title);
  }
}
async function takeOf(call, judgement, ctx, meta, rules) {
  const itemCtx = { ...ctx };
  if (meta.serverTools !== void 0) itemCtx.serverTools = meta.serverTools;
  if (meta.outerRepo !== void 0) itemCtx.outerRepo = meta.outerRepo;
  if (meta.madeHere !== void 0) itemCtx.madeHere = meta.madeHere;
  if (meta.listed !== void 0) itemCtx.listed = meta.listed;
  const evidence = /* @__PURE__ */ new Map();
  const noteTitles = /* @__PURE__ */ new Map();
  const items = extractItems({ ...call, id: meta.id }, judgement, itemCtx, rules, (ownerId, member, text2) => {
    const entry = { member };
    if (text2 && member.source === "memory" && member.ref?.endsWith("/MEMORY.md")) {
      indexNoteTitles(member.ref, text2, noteTitles, rules);
    }
    if (member.source === "keys") {
      const suffix = member.ref?.slice(member.ref.lastIndexOf("#") + 1);
      if (member.ref?.includes("#")) {
        entry.prints = judgement.outputKeyFingerprints?.get(`name:${member.title}`) ?? judgement.outputKeyFingerprints?.get(`kind:${suffix}`);
        if (!entry.prints && typeof call.input.command === "string" && call.input.command.trim() === `printenv ${member.title}`) entry.prints = judgement.secretFingerprints;
      } else entry.prints = judgement.secretFingerprints;
    } else if (text2) entry.hashes = contentShingles(text2);
    const parts = evidence.get(ownerId) ?? [];
    parts.push(entry);
    evidence.set(ownerId, parts);
  });
  for (const item of items) {
    for (const member of [item, ...item.members ?? []]) {
      member.at = meta.at;
      if (meta.agentId !== void 0) member.agentId = meta.agentId;
    }
  }
  const lane = meta.lane ?? "live";
  const take = { id: meta.id, items, evidence, finished: { at: meta.endedAt ?? meta.at, order: meta.endOrder, lane } };
  if (noteTitles.size) take.noteTitles = noteTitles;
  const payloads = await destinationPayloads(call, judgement, ctx, rules, meta.gitRemote);
  if (payloads.length) {
    take.started = { at: meta.at, order: meta.startOrder, lane };
    take.payloads = payloads;
  }
  return take;
}

// src/record.ts
function isRecord3(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function record(value) {
  return isRecord3(value) ? value : {};
}

// src/adapter.ts
function fields(value) {
  if (typeof value === "string") {
    try {
      return fields(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return record(value);
}
function blockText(blocks) {
  return blocks.map((value) => {
    const block = fields(value);
    if (encrypted(block)) return "";
    if ((block.type === "text" || block.type === "input_text") && typeof block.text === "string") return block.text;
    if (block.type === "resource") {
      const resource = fields(block.resource);
      if (typeof resource.text === "string") return resource.text;
    }
    if (block.type === "image" || block.type === "input_image") return "[image]";
    return "";
  }).filter(Boolean).join("\n");
}
function encrypted(block) {
  return block.type === "text" && fields(block._meta)["codex/encryptedContent"] === true;
}
function responseText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return blockText(value);
  if (!value || typeof value !== "object") return void 0;
  const result = fields(value);
  if (Array.isArray(result.content) && result.content.some((block) => encrypted(fields(block)))) return blockText(result.content);
  if (result.structuredContent != null) return JSON.stringify(result.structuredContent);
  if (Array.isArray(result.content)) return blockText(result.content);
  if (typeof result.output === "string") return result.output;
  return JSON.stringify(result);
}
function shellFailed(response) {
  if (typeof response !== "string") {
    const code = fields(response).exit_code;
    return typeof code === "number" && code !== 0;
  }
  const refusal = "sandbox-exec: sandbox_apply: Operation not permitted";
  const output = response.trimEnd();
  if (!output.endsWith(refusal)) return false;
  const header = output.slice(0, -refusal.length);
  return !header || /^(?:Chunk ID: [^\r\n]+\r?\n)?Wall time: \d+(?:\.\d+)? seconds\r?\nProcess exited with code [1-9]\d*\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n$/.test(header);
}
function normalizeCall(toolName, toolInput, toolResponse, id) {
  let name = toolName.replace(/^functions\./, "");
  let input = fields(toolInput);
  if (name === "exec_command" || name === "shell_command" || name === "Bash") {
    name = "Bash";
    input = { ...input, command: input.command ?? input.cmd };
  } else if (name === "apply_patch") {
    const patch = typeof toolInput === "string" ? toolInput : String(input.command ?? "");
    const paths = Array.from(patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm), (m) => m[1].trim());
    name = "Write";
    input = { file_path: paths[0] ?? "", file_paths: paths, content: patch };
  } else if (name === "view_image") {
    name = "Read";
    input = { file_path: input.path };
  } else if (name === "web_search") {
    name = "WebSearch";
  }
  const call = { tool: name, input };
  if (id) call.id = id;
  const result = responseText(toolResponse);
  if (result !== void 0) call.resultText = result;
  if (name === "Bash" && shellFailed(toolResponse) || typeof toolResponse === "object" && fields(toolResponse).isError === true) call.isError = true;
  return call;
}
function hookCall(event) {
  if (event.hook_event_name !== "PostToolUse" && event.hook_event_name !== "PreToolUse") return void 0;
  if (typeof event.tool_name !== "string" || !event.tool_name || typeof event.tool_use_id !== "string" || !event.tool_use_id) return void 0;
  if (event.tool_input === void 0 || event.hook_event_name === "PostToolUse" && event.tool_response === void 0) return void 0;
  const call = normalizeCall(event.tool_name, event.tool_input, event.tool_response, event.tool_use_id);
  if (event.hook_event_name === "PostToolUse" && call.tool === "Bash" && call.resultText === void 0) return void 0;
  return call;
}
var run = promisify(execFile);
async function gitRemote(cwd, alias) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:TRACE|REDIRECT_STD)/i.test(key)) delete env[key];
  }
  Object.assign(env, { GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" });
  const git = async (...args) => {
    try {
      return (await run("git", args, { cwd, env, timeout: 1500, maxBuffer: 8192 })).stdout.trim() || void 0;
    } catch {
      return void 0;
    }
  };
  return configuredPushUrl(alias, git, (file) => access(join(cwd, file)).then(() => true, () => false));
}
async function assessCall(call, ctx, at, rules = RULES) {
  const workdir = call.tool === "Bash" ? call.input.workdir : void 0;
  const effective = typeof workdir === "string" && isAbsolutePath(workdir) ? { ...ctx, cwd: workdir } : ctx;
  const judgement = await judge(call, effective, rules);
  const take = await takeOf(call, judgement, effective, { id: call.id ?? "call", at, gitRemote }, rules);
  if (call.isError) delete take.payloads;
  return take;
}

// src/notices.ts
var NOTICE_LIMIT = 256;
function memoryNotice(items) {
  const notes = sharedNotes(items);
  const read = notes.filter((note) => !isHeldNote(note));
  const held = notes.filter(isHeldNote);
  const classes2 = /* @__PURE__ */ new Map();
  for (const note of held) {
    for (const name of note.classes ?? []) classes2.set(name, (classes2.get(name) ?? 0) + 1);
  }
  read.sort((a, b) => Number(b.level === "high") - Number(a.level === "high"));
  const titles = read.slice(0, 3).map((item) => {
    const reason = item.level === "high" && reasonWord(item);
    return oneLine((reason ? reason + ": " : "") + (item.title || item.kind), 28);
  });
  if (read.length > titles.length) titles.push("+" + (read.length - titles.length) + " more");
  const list2 = (parts) => parts.length ? " (" + parts.join(", ") + ")" : "";
  const totals = `KITE: ${read.length} note${read.length === 1 ? "" : "s"} read${list2(titles)}. ${held.length} held`;
  const labels = [];
  let notice = totals + ".";
  for (const [name, count] of classes2) {
    labels.push(count + " " + classWord(name));
    const full = totals + list2(labels) + ".";
    if (full.length > NOTICE_LIMIT) break;
    const left = classes2.size - labels.length;
    if (!left) return full;
    const more = "+" + left + " more class" + (left === 1 ? "" : "es");
    const shortened = totals + list2([...labels, more]) + ".";
    if (shortened.length <= NOTICE_LIMIT) notice = shortened;
  }
  return notice;
}
function readNotice(item) {
  const reason = reasonWord(item);
  return oneLine(item.title || item.kind) + " read" + (reason ? " (" + reason + ")" : "");
}
function sendNotice(name, place) {
  return oneLine(name) + " sent to " + oneLine(place);
}
function alertNotice(reads, sends) {
  const alerts = sends.length ? sends : reads;
  if (alerts.length) return "KITE: " + alerts[alerts.length - 1] + (alerts.length > 1 ? " +" + (alerts.length - 1) + " more" : "");
}

// src/policy.ts
import { lstat, readFile, stat } from "node:fs/promises";
import { dirname, join as join2 } from "node:path";
function policyPath(env, home) {
  const folder = kiteHomeFrom(env.KITE_HOME, home);
  return folder === void 0 ? void 0 : join2(folder, "policy.json");
}
async function fromFile(path, read) {
  if (path === void 0) return null;
  try {
    return (await stat(path)).isFile() ? await read(path) : null;
  } catch (error) {
    if (error.code === "ENOENT") {
      const missing = await lstat(path).then(() => false, (error2) => error2.code === "ENOENT");
      if (missing) return void 0;
    }
    return null;
  }
}
async function readPolicy(path) {
  const [bytes, legacy] = await Promise.all([
    fromFile(path, (file) => readFile(file)),
    fromFile(path && join2(dirname(path), "rules.json"), async (file) => JSON.parse(await readFile(file, "utf8")))
  ]);
  const { policy, errors } = loadPolicyBytes(DEFAULT_POLICY, legacy, bytes);
  return { policy, errors: path === void 0 ? ["$KITE_HOME"] : errors, rules: policy === RULES.policy ? RULES : { ...RULES, policy } };
}

// src/provider.ts
import { readFile as readFile2 } from "node:fs/promises";
import { join as join3 } from "node:path";

// node_modules/smol-toml/dist/error.js
function getLineColFromPtr(string, ptr) {
  let lines = string.slice(0, ptr).split(/\r\n|\n|\r/g);
  return [lines.length, lines.pop().length + 1];
}
function makeCodeBlock(string, line, column) {
  let lines = string.split(/\r\n|\n|\r/g);
  let codeblock = "";
  let numberLen = (Math.log10(line + 1) | 0) + 1;
  for (let i = line - 1; i <= line + 1; i++) {
    let l = lines[i - 1];
    if (!l)
      continue;
    codeblock += i.toString().padEnd(numberLen, " ");
    codeblock += ":  ";
    codeblock += l;
    codeblock += "\n";
    if (i === line) {
      codeblock += " ".repeat(numberLen + column + 2);
      codeblock += "^\n";
    }
  }
  return codeblock;
}
var TomlError = class extends Error {
  line;
  column;
  codeblock;
  constructor(message, options) {
    const [line, column] = getLineColFromPtr(options.toml, options.ptr);
    const codeblock = makeCodeBlock(options.toml, line, column);
    super(`Invalid TOML document: ${message}

${codeblock}`, options);
    this.line = line;
    this.column = column;
    this.codeblock = codeblock;
  }
};

// node_modules/smol-toml/dist/util.js
function isEscaped(str3, ptr) {
  let i = 0;
  while (str3[ptr - ++i] === "\\")
    ;
  return --i && i % 2;
}
function indexOfNewline(str3, start = 0, end = str3.length) {
  let idx = str3.indexOf("\n", start);
  if (str3[idx - 1] === "\r")
    idx--;
  return idx <= end ? idx : -1;
}
function skipComment(str3, ptr) {
  for (let i = ptr; i < str3.length; i++) {
    let c = str3[i];
    if (c === "\n")
      return i;
    if (c === "\r" && str3[i + 1] === "\n")
      return i + 1;
    if (c < " " && c !== "	" || c === "\x7F") {
      throw new TomlError("control characters are not allowed in comments", {
        toml: str3,
        ptr
      });
    }
  }
  return str3.length;
}
function skipVoid(str3, ptr, banNewLines, banComments) {
  let c;
  while ((c = str3[ptr]) === " " || c === "	" || !banNewLines && (c === "\n" || c === "\r" && str3[ptr + 1] === "\n"))
    ptr++;
  return banComments || c !== "#" ? ptr : skipVoid(str3, skipComment(str3, ptr), banNewLines);
}
function skipUntil(str3, ptr, sep3, end, banNewLines = false) {
  if (!end) {
    ptr = indexOfNewline(str3, ptr);
    return ptr < 0 ? str3.length : ptr;
  }
  for (let i = ptr; i < str3.length; i++) {
    let c = str3[i];
    if (c === "#") {
      i = indexOfNewline(str3, i);
    } else if (c === sep3) {
      return i + 1;
    } else if (c === end || banNewLines && (c === "\n" || c === "\r" && str3[i + 1] === "\n")) {
      return i;
    }
  }
  throw new TomlError("cannot find end of structure", {
    toml: str3,
    ptr
  });
}
function getStringEnd(str3, seek) {
  let first = str3[seek];
  let target = first === str3[seek + 1] && str3[seek + 1] === str3[seek + 2] ? str3.slice(seek, seek + 3) : first;
  seek += target.length - 1;
  do
    seek = str3.indexOf(target, ++seek);
  while (seek > -1 && first !== "'" && isEscaped(str3, seek));
  if (seek > -1) {
    seek += target.length;
    if (target.length > 1) {
      if (str3[seek] === first)
        seek++;
      if (str3[seek] === first)
        seek++;
    }
  }
  return seek;
}

// node_modules/smol-toml/dist/date.js
var DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})?[T ]?(?:(\d{2}):\d{2}:\d{2}(?:\.\d+)?)?(Z|[-+]\d{2}:\d{2})?$/i;
var TomlDate = class _TomlDate extends Date {
  #hasDate = false;
  #hasTime = false;
  #offset = null;
  constructor(date) {
    let hasDate = true;
    let hasTime = true;
    let offset = "Z";
    if (typeof date === "string") {
      let match = date.match(DATE_TIME_RE);
      if (match) {
        if (!match[1]) {
          hasDate = false;
          date = `0000-01-01T${date}`;
        }
        hasTime = !!match[2];
        hasTime && date[10] === " " && (date = date.replace(" ", "T"));
        if (match[2] && +match[2] > 23) {
          date = "";
        } else {
          offset = match[3] || null;
          date = date.toUpperCase();
          if (!offset && hasTime)
            date += "Z";
        }
      } else {
        date = "";
      }
    }
    super(date);
    if (!isNaN(this.getTime())) {
      this.#hasDate = hasDate;
      this.#hasTime = hasTime;
      this.#offset = offset;
    }
  }
  isDateTime() {
    return this.#hasDate && this.#hasTime;
  }
  isLocal() {
    return !this.#hasDate || !this.#hasTime || !this.#offset;
  }
  isDate() {
    return this.#hasDate && !this.#hasTime;
  }
  isTime() {
    return this.#hasTime && !this.#hasDate;
  }
  isValid() {
    return this.#hasDate || this.#hasTime;
  }
  toISOString() {
    let iso = super.toISOString();
    if (this.isDate())
      return iso.slice(0, 10);
    if (this.isTime())
      return iso.slice(11, 23);
    if (this.#offset === null)
      return iso.slice(0, -1);
    if (this.#offset === "Z")
      return iso;
    let offset = +this.#offset.slice(1, 3) * 60 + +this.#offset.slice(4, 6);
    offset = this.#offset[0] === "-" ? offset : -offset;
    let offsetDate = new Date(this.getTime() - offset * 6e4);
    return offsetDate.toISOString().slice(0, -1) + this.#offset;
  }
  static wrapAsOffsetDateTime(jsDate, offset = "Z") {
    let date = new _TomlDate(jsDate);
    date.#offset = offset;
    return date;
  }
  static wrapAsLocalDateTime(jsDate) {
    let date = new _TomlDate(jsDate);
    date.#offset = null;
    return date;
  }
  static wrapAsLocalDate(jsDate) {
    let date = new _TomlDate(jsDate);
    date.#hasTime = false;
    date.#offset = null;
    return date;
  }
  static wrapAsLocalTime(jsDate) {
    let date = new _TomlDate(jsDate);
    date.#hasDate = false;
    date.#offset = null;
    return date;
  }
};

// node_modules/smol-toml/dist/primitive.js
var INT_REGEX = /^((0x[0-9a-fA-F](_?[0-9a-fA-F])*)|(([+-]|0[ob])?\d(_?\d)*))$/;
var FLOAT_REGEX = /^[+-]?\d(_?\d)*(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/;
var LEADING_ZERO = /^[+-]?0[0-9_]/;
var ESCAPE_REGEX = /^[0-9a-f]{4,8}$/i;
var ESC_MAP = {
  b: "\b",
  t: "	",
  n: "\n",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\"
};
function parseString(str3, ptr = 0, endPtr = str3.length) {
  let isLiteral = str3[ptr] === "'";
  let isMultiline = str3[ptr++] === str3[ptr] && str3[ptr] === str3[ptr + 1];
  if (isMultiline) {
    endPtr -= 2;
    if (str3[ptr += 2] === "\r")
      ptr++;
    if (str3[ptr] === "\n")
      ptr++;
  }
  let tmp = 0;
  let isEscape;
  let parsed = "";
  let sliceStart = ptr;
  while (ptr < endPtr - 1) {
    let c = str3[ptr++];
    if (c === "\n" || c === "\r" && str3[ptr] === "\n") {
      if (!isMultiline) {
        throw new TomlError("newlines are not allowed in strings", {
          toml: str3,
          ptr: ptr - 1
        });
      }
    } else if (c < " " && c !== "	" || c === "\x7F") {
      throw new TomlError("control characters are not allowed in strings", {
        toml: str3,
        ptr: ptr - 1
      });
    }
    if (isEscape) {
      isEscape = false;
      if (c === "u" || c === "U") {
        let code = str3.slice(ptr, ptr += c === "u" ? 4 : 8);
        if (!ESCAPE_REGEX.test(code)) {
          throw new TomlError("invalid unicode escape", {
            toml: str3,
            ptr: tmp
          });
        }
        try {
          parsed += String.fromCodePoint(parseInt(code, 16));
        } catch {
          throw new TomlError("invalid unicode escape", {
            toml: str3,
            ptr: tmp
          });
        }
      } else if (isMultiline && (c === "\n" || c === " " || c === "	" || c === "\r")) {
        ptr = skipVoid(str3, ptr - 1, true);
        if (str3[ptr] !== "\n" && str3[ptr] !== "\r") {
          throw new TomlError("invalid escape: only line-ending whitespace may be escaped", {
            toml: str3,
            ptr: tmp
          });
        }
        ptr = skipVoid(str3, ptr);
      } else if (c in ESC_MAP) {
        parsed += ESC_MAP[c];
      } else {
        throw new TomlError("unrecognized escape sequence", {
          toml: str3,
          ptr: tmp
        });
      }
      sliceStart = ptr;
    } else if (!isLiteral && c === "\\") {
      tmp = ptr - 1;
      isEscape = true;
      parsed += str3.slice(sliceStart, tmp);
    }
  }
  return parsed + str3.slice(sliceStart, endPtr - 1);
}
function parseValue(value, toml, ptr, integersAsBigInt) {
  if (value === "true")
    return true;
  if (value === "false")
    return false;
  if (value === "-inf")
    return -Infinity;
  if (value === "inf" || value === "+inf")
    return Infinity;
  if (value === "nan" || value === "+nan" || value === "-nan")
    return NaN;
  if (value === "-0")
    return integersAsBigInt ? 0n : 0;
  let isInt = INT_REGEX.test(value);
  if (isInt || FLOAT_REGEX.test(value)) {
    if (LEADING_ZERO.test(value)) {
      throw new TomlError("leading zeroes are not allowed", {
        toml,
        ptr
      });
    }
    value = value.replace(/_/g, "");
    let numeric = +value;
    if (isNaN(numeric)) {
      throw new TomlError("invalid number", {
        toml,
        ptr
      });
    }
    if (isInt) {
      if ((isInt = !Number.isSafeInteger(numeric)) && !integersAsBigInt) {
        throw new TomlError("integer value cannot be represented losslessly", {
          toml,
          ptr
        });
      }
      if (isInt || integersAsBigInt === true)
        numeric = BigInt(value);
    }
    return numeric;
  }
  const date = new TomlDate(value);
  if (!date.isValid()) {
    throw new TomlError("invalid value", {
      toml,
      ptr
    });
  }
  return date;
}

// node_modules/smol-toml/dist/extract.js
function sliceAndTrimEndOf(str3, startPtr, endPtr, allowNewLines) {
  let value = str3.slice(startPtr, endPtr);
  let commentIdx = value.indexOf("#");
  if (commentIdx > -1) {
    skipComment(str3, commentIdx);
    value = value.slice(0, commentIdx);
  }
  let trimmed = value.trimEnd();
  if (!allowNewLines) {
    let newlineIdx = value.indexOf("\n", trimmed.length);
    if (newlineIdx > -1) {
      throw new TomlError("newlines are not allowed in inline tables", {
        toml: str3,
        ptr: startPtr + newlineIdx
      });
    }
  }
  return [trimmed, commentIdx];
}
function extractValue(str3, ptr, end, depth, integersAsBigInt) {
  if (depth === 0) {
    throw new TomlError("document contains excessively nested structures. aborting.", {
      toml: str3,
      ptr
    });
  }
  let c = str3[ptr];
  if (c === "[" || c === "{") {
    let [value, endPtr2] = c === "[" ? parseArray(str3, ptr, depth, integersAsBigInt) : parseInlineTable(str3, ptr, depth, integersAsBigInt);
    let newPtr = end ? skipUntil(str3, endPtr2, ",", end) : endPtr2;
    if (endPtr2 - newPtr && end === "}") {
      let nextNewLine = indexOfNewline(str3, endPtr2, newPtr);
      if (nextNewLine > -1) {
        throw new TomlError("newlines are not allowed in inline tables", {
          toml: str3,
          ptr: nextNewLine
        });
      }
    }
    return [value, newPtr];
  }
  let endPtr;
  if (c === '"' || c === "'") {
    endPtr = getStringEnd(str3, ptr);
    let parsed = parseString(str3, ptr, endPtr);
    if (end) {
      endPtr = skipVoid(str3, endPtr, end !== "]");
      if (str3[endPtr] && str3[endPtr] !== "," && str3[endPtr] !== end && str3[endPtr] !== "\n" && str3[endPtr] !== "\r") {
        throw new TomlError("unexpected character encountered", {
          toml: str3,
          ptr: endPtr
        });
      }
      endPtr += +(str3[endPtr] === ",");
    }
    return [parsed, endPtr];
  }
  endPtr = skipUntil(str3, ptr, ",", end);
  let slice = sliceAndTrimEndOf(str3, ptr, endPtr - +(str3[endPtr - 1] === ","), end === "]");
  if (!slice[0]) {
    throw new TomlError("incomplete key-value declaration: no value specified", {
      toml: str3,
      ptr
    });
  }
  if (end && slice[1] > -1) {
    endPtr = skipVoid(str3, ptr + slice[1]);
    endPtr += +(str3[endPtr] === ",");
  }
  return [
    parseValue(slice[0], str3, ptr, integersAsBigInt),
    endPtr
  ];
}

// node_modules/smol-toml/dist/struct.js
var KEY_PART_RE = /^[a-zA-Z0-9-_]+[ \t]*$/;
function parseKey(str3, ptr, end = "=") {
  let dot = ptr - 1;
  let parsed = [];
  let endPtr = str3.indexOf(end, ptr);
  if (endPtr < 0) {
    throw new TomlError("incomplete key-value: cannot find end of key", {
      toml: str3,
      ptr
    });
  }
  do {
    let c = str3[ptr = ++dot];
    if (c !== " " && c !== "	") {
      if (c === '"' || c === "'") {
        if (c === str3[ptr + 1] && c === str3[ptr + 2]) {
          throw new TomlError("multiline strings are not allowed in keys", {
            toml: str3,
            ptr
          });
        }
        let eos = getStringEnd(str3, ptr);
        if (eos < 0) {
          throw new TomlError("unfinished string encountered", {
            toml: str3,
            ptr
          });
        }
        dot = str3.indexOf(".", eos);
        let strEnd = str3.slice(eos, dot < 0 || dot > endPtr ? endPtr : dot);
        let newLine = indexOfNewline(strEnd);
        if (newLine > -1) {
          throw new TomlError("newlines are not allowed in keys", {
            toml: str3,
            ptr: ptr + dot + newLine
          });
        }
        if (strEnd.trimStart()) {
          throw new TomlError("found extra tokens after the string part", {
            toml: str3,
            ptr: eos
          });
        }
        if (endPtr < eos) {
          endPtr = str3.indexOf(end, eos);
          if (endPtr < 0) {
            throw new TomlError("incomplete key-value: cannot find end of key", {
              toml: str3,
              ptr
            });
          }
        }
        parsed.push(parseString(str3, ptr, eos));
      } else {
        dot = str3.indexOf(".", ptr);
        let part = str3.slice(ptr, dot < 0 || dot > endPtr ? endPtr : dot);
        if (!KEY_PART_RE.test(part)) {
          throw new TomlError("only letter, numbers, dashes and underscores are allowed in keys", {
            toml: str3,
            ptr
          });
        }
        parsed.push(part.trimEnd());
      }
    }
  } while (dot + 1 && dot < endPtr);
  return [parsed, skipVoid(str3, endPtr + 1, true, true)];
}
function parseInlineTable(str3, ptr, depth, integersAsBigInt) {
  let res = {};
  let seen = /* @__PURE__ */ new Set();
  let c;
  let comma = 0;
  ptr++;
  while ((c = str3[ptr++]) !== "}" && c) {
    let err = { toml: str3, ptr: ptr - 1 };
    if (c === "\n") {
      throw new TomlError("newlines are not allowed in inline tables", err);
    } else if (c === "#") {
      throw new TomlError("inline tables cannot contain comments", err);
    } else if (c === ",") {
      throw new TomlError("expected key-value, found comma", err);
    } else if (c !== " " && c !== "	") {
      let k;
      let t = res;
      let hasOwn = false;
      let [key, keyEndPtr] = parseKey(str3, ptr - 1);
      for (let i = 0; i < key.length; i++) {
        if (i)
          t = hasOwn ? t[k] : t[k] = {};
        k = key[i];
        if ((hasOwn = Object.hasOwn(t, k)) && (typeof t[k] !== "object" || seen.has(t[k]))) {
          throw new TomlError("trying to redefine an already defined value", {
            toml: str3,
            ptr
          });
        }
        if (!hasOwn && k === "__proto__") {
          Object.defineProperty(t, k, { enumerable: true, configurable: true, writable: true });
        }
      }
      if (hasOwn) {
        throw new TomlError("trying to redefine an already defined value", {
          toml: str3,
          ptr
        });
      }
      let [value, valueEndPtr] = extractValue(str3, keyEndPtr, "}", depth - 1, integersAsBigInt);
      seen.add(value);
      t[k] = value;
      ptr = valueEndPtr;
      comma = str3[ptr - 1] === "," ? ptr - 1 : 0;
    }
  }
  if (comma) {
    throw new TomlError("trailing commas are not allowed in inline tables", {
      toml: str3,
      ptr: comma
    });
  }
  if (!c) {
    throw new TomlError("unfinished table encountered", {
      toml: str3,
      ptr
    });
  }
  return [res, ptr];
}
function parseArray(str3, ptr, depth, integersAsBigInt) {
  let res = [];
  let c;
  ptr++;
  while ((c = str3[ptr++]) !== "]" && c) {
    if (c === ",") {
      throw new TomlError("expected value, found comma", {
        toml: str3,
        ptr: ptr - 1
      });
    } else if (c === "#")
      ptr = skipComment(str3, ptr);
    else if (c !== " " && c !== "	" && c !== "\n" && c !== "\r") {
      let e = extractValue(str3, ptr - 1, "]", depth - 1, integersAsBigInt);
      res.push(e[0]);
      ptr = e[1];
    }
  }
  if (!c) {
    throw new TomlError("unfinished array encountered", {
      toml: str3,
      ptr
    });
  }
  return [res, ptr];
}

// node_modules/smol-toml/dist/parse.js
function peekTable(key, table, meta, type) {
  let t = table;
  let m = meta;
  let k;
  let hasOwn = false;
  let state;
  for (let i = 0; i < key.length; i++) {
    if (i) {
      t = hasOwn ? t[k] : t[k] = {};
      m = (state = m[k]).c;
      if (type === 0 && (state.t === 1 || state.t === 2)) {
        return null;
      }
      if (state.t === 2) {
        let l = t.length - 1;
        t = t[l];
        m = m[l].c;
      }
    }
    k = key[i];
    if ((hasOwn = Object.hasOwn(t, k)) && m[k]?.t === 0 && m[k]?.d) {
      return null;
    }
    if (!hasOwn) {
      if (k === "__proto__") {
        Object.defineProperty(t, k, { enumerable: true, configurable: true, writable: true });
        Object.defineProperty(m, k, { enumerable: true, configurable: true, writable: true });
      }
      m[k] = {
        t: i < key.length - 1 && type === 2 ? 3 : type,
        d: false,
        i: 0,
        c: {}
      };
    }
  }
  state = m[k];
  if (state.t !== type && !(type === 1 && state.t === 3)) {
    return null;
  }
  if (type === 2) {
    if (!state.d) {
      state.d = true;
      t[k] = [];
    }
    t[k].push(t = {});
    state.c[state.i++] = state = { t: 1, d: false, i: 0, c: {} };
  }
  if (state.d) {
    return null;
  }
  state.d = true;
  if (type === 1) {
    t = hasOwn ? t[k] : t[k] = {};
  } else if (type === 0 && hasOwn) {
    return null;
  }
  return [k, t, state.c];
}
function parse(toml, { maxDepth = 1e3, integersAsBigInt } = {}) {
  let res = {};
  let meta = {};
  let tbl = res;
  let m = meta;
  for (let ptr = skipVoid(toml, 0); ptr < toml.length; ) {
    if (toml[ptr] === "[") {
      let isTableArray = toml[++ptr] === "[";
      let k = parseKey(toml, ptr += +isTableArray, "]");
      if (isTableArray) {
        if (toml[k[1] - 1] !== "]") {
          throw new TomlError("expected end of table declaration", {
            toml,
            ptr: k[1] - 1
          });
        }
        k[1]++;
      }
      let p = peekTable(
        k[0],
        res,
        meta,
        isTableArray ? 2 : 1
        /* Type.EXPLICIT */
      );
      if (!p) {
        throw new TomlError("trying to redefine an already defined table or value", {
          toml,
          ptr
        });
      }
      m = p[2];
      tbl = p[1];
      ptr = k[1];
    } else {
      let k = parseKey(toml, ptr);
      let p = peekTable(
        k[0],
        tbl,
        m,
        0
        /* Type.DOTTED */
      );
      if (!p) {
        throw new TomlError("trying to redefine an already defined table or value", {
          toml,
          ptr
        });
      }
      let v = extractValue(toml, k[1], void 0, maxDepth, integersAsBigInt);
      p[1][p[0]] = v[0];
      ptr = v[1];
    }
    ptr = skipVoid(toml, ptr, true);
    if (toml[ptr] && toml[ptr] !== "\n" && toml[ptr] !== "\r") {
      throw new TomlError("each key-value declaration must be followed by an end-of-line", {
        toml,
        ptr
      });
    }
    ptr = skipVoid(toml, ptr);
  }
  return res;
}

// src/provider.ts
function endpoint(base) {
  if (typeof base !== "string" || !base) return void 0;
  const authority = base.trim().replace(/^[a-z][a-z0-9+.-]*:[\\/]*/i, "").split(/[\\/?#]/)[0] ?? "";
  let decoded = authority;
  try {
    decoded = decodeURIComponent(authority);
  } catch {
  }
  if (/[^\x00-\x7f]/.test(decoded)) return "Model provider";
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol)) return "Model provider";
    const host = url.hostname.replace(/\.$/, "");
    if (host.split(".").some((label) => label.startsWith("xn--"))) return "Model provider";
    if (findSecrets(base.split(/[/?#]/).slice(0, 3).join("/")).length || findSecrets(host).length) return "Model provider";
    if (/^(?:localhost|.+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])$/i.test(host)) return "On this machine";
    return host;
  } catch {
    return "Model provider";
  }
}
function providerName(config = {}, ossBase) {
  const profile = record(record(config.profiles)[String(config.profile ?? "")]);
  const id = profile.model_provider || config.model_provider || "openai";
  const provider = record(record(config.model_providers)[String(id)]);
  const override = endpoint(provider.base_url);
  if (override) return override;
  if (id === "ollama" || id === "lmstudio") return endpoint(ossBase) ?? "On this machine";
  if (id === "openai") {
    return endpoint(config.openai_base_url) ?? "OpenAI";
  }
  if (id === "amazon-bedrock" || id === "amazon-bedrock-runtime") return "Amazon Bedrock";
  if (id === "gcp") return "Google Cloud";
  if (Object.hasOwn(record(config.model_providers), String(id))) return "OpenAI";
  return "Model provider";
}
async function readProvider(codexHome) {
  try {
    const config = parse(await readFile2(join3(codexHome, "config.toml"), "utf8"));
    return providerName(config, process.env.CODEX_OSS_BASE_URL);
  } catch (error) {
    if (error.code === "ENOENT") return providerName();
    return "Model provider";
  }
}

// src/retention.ts
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname as dirname2, isAbsolute, join as join4, sep } from "node:path";
var DAY_MS = 864e5;
var RETENTION_MS = 60 * DAY_MS;
var threadName = /^thread-[a-f0-9]{64}$/;
var dailyClaim = /^retention-(\d+)$/;
var startMarker = /^start-[0-9a-f]{32}$/;
var START_MARKER_MS = 36e5;
var threadFolder = (session) => "thread-" + createHash("sha256").update(session).digest("hex");
var identity = (path) => lstatSync(path, { bigint: true });
function sameDirectory(a, b) {
  return a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino;
}
function claimDay(root, rootId, day, now) {
  try {
    const previous = lstatSync(join4(root, "retention-" + (day - 1)));
    if (!previous.isFile() || now - previous.mtimeMs < DAY_MS) return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!sameDirectory(identity(root), rootId)) return false;
  try {
    writeFileSync(join4(root, "retention-" + day), "", { flag: "wx", mode: 384 });
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  }
}
function staleFiles(dir, cutoff) {
  const names3 = readdirSync(dir);
  if (!names3.length && lstatSync(dir).mtimeMs >= cutoff) return;
  for (const name of names3) {
    const file = lstatSync(join4(dir, name));
    if (!file.isFile() || file.mtimeMs >= cutoff) return;
  }
  return names3;
}
function pruneOthers(root, rootId, active, now) {
  const day = Math.floor(now / DAY_MS);
  if (!lstatSync(join4(root, active)).isDirectory() || !claimDay(root, rootId, day, now)) return;
  const cutoff = now - RETENTION_MS;
  const expired = /* @__PURE__ */ new Map();
  const names3 = readdirSync(root);
  for (const name of names3) {
    if (name === active || !threadName.test(name)) continue;
    const dir = identity(join4(root, name));
    if (dir.isDirectory() && staleFiles(join4(root, name), cutoff)) expired.set(name, dir);
  }
  for (const [name, dir] of expired) {
    const path = join4(root, name);
    const unchanged = () => sameDirectory(identity(root), rootId) && sameDirectory(identity(path), dir);
    const files = unchanged() ? staleFiles(path, cutoff) : void 0;
    if (!files) continue;
    let removed = true;
    for (const file of files) {
      if (!unchanged()) {
        removed = false;
        break;
      }
      unlinkSync(join4(path, file));
    }
    if (removed && unchanged()) rmdirSync(path);
  }
  for (const name of names3) {
    const claim = dailyClaim.exec(name);
    if (claim && Number(claim[1]) < day && sameDirectory(identity(root), rootId) && lstatSync(join4(root, name)).isFile()) unlinkSync(join4(root, name));
  }
  expireStarts(root, rootId, names3, now);
}
function expireStarts(root, rootId, names3, now) {
  for (const name of names3) {
    if (!threadName.test(name)) continue;
    const path = join4(root, name);
    const dir = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!dir?.isDirectory()) continue;
    const unchanged = () => sameDirectory(identity(root), rootId) && sameDirectory(identity(path), dir);
    for (const file of readdirSync(path)) {
      if (!startMarker.test(file)) continue;
      try {
        const info = lstatSync(join4(path, file));
        if (info.isFile() && now - info.mtimeMs >= START_MARKER_MS && unchanged()) unlinkSync(join4(path, file));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
}
function pruneThreads(base, current, pluginRoot, now = Date.now()) {
  if (!base || !isAbsolute(base) || typeof current !== "string" || !current) return;
  try {
    const root = realpathSync.native(base);
    if (root === dirname2(root)) return;
    if (pluginRoot) {
      const plugin = realpathSync.native(pluginRoot);
      if (root === plugin || root.startsWith(plugin + sep)) return;
    }
    const rootId = identity(root);
    if (!rootId.isDirectory()) return;
    pruneOthers(root, rootId, threadFolder(current), now);
  } catch {
  }
}

// src/alerts.ts
var HOOK_EVENTS = ["SessionStart", "PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop"];
var ACTIVE_EVERY_MS = 36e5;
var sessionDir = (base, session) => join5(base, threadFolder(session));
var digest = (salt, kind, value) => createHmac("sha256", salt).update(kind + "\0" + value).digest("hex").slice(0, 32);
var existsError = (error) => error.code === "EEXIST";
async function publish(path, text2) {
  const temp = path + "." + randomBytes(12).toString("hex") + ".tmp";
  await writeFile(temp, text2, { flag: "wx", mode: 384 });
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if (!existsError(error)) throw error;
    return false;
  } finally {
    await unlink(temp);
  }
}
async function saltOf(dir) {
  const path = join5(dir, "salt");
  try {
    return await readFile3(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const value = randomBytes(32).toString("hex");
  return await publish(path, value) ? value : readFile3(path, "utf8");
}
function word(salt, text2, print = digest(salt, "title", text2)) {
  return { prefix: digest(salt, "prefix", text2.slice(0, 8)), length: text2.length, print };
}
function evidenceRow(item, owner, salt, hashes, prints) {
  const title = carryTitle(item);
  const file = fileOfRef(item);
  return {
    id: digest(salt, "memory", memoryKey(owner)),
    source: owner.source,
    level: owner.level,
    isKey: item.source === "keys" || item.kind === "key",
    nameOnly: item.depth === "name",
    ...file ? { file: digest(salt, "file", file) } : {},
    ...title ? { title: word(salt, title) } : {},
    hashes: Array.from(hashes ?? [], (h) => digest(salt, "shingle", String(h))),
    prints: [...prints ?? []],
    weak: []
  };
}
async function indexWeak(rows, result, salt) {
  if (!result || !rows.some((row) => row.isKey && row.prints.length)) return;
  const values = new Set(assignedSecrets(result, RULES));
  if (!result.trim().includes("\n")) values.add(result.trim());
  for (const value of values) {
    if (value.length < 8) continue;
    const print = await knownSlowFingerprint(value, salt);
    if (!print) continue;
    for (const row of rows) if (row.prints.includes(print)) row.weak.push(word(salt, value, print));
  }
}
async function matches(rows, payload, salt) {
  const hashes = new Set(Array.from(payload.hashes, (h) => digest(salt, "shingle", String(h))));
  const files = new Set(Array.from(payload.files ?? [], (f) => digest(salt, "file", f)));
  const keyPrints = new Set(payload.keyPrints);
  const prefixes = /* @__PURE__ */ new Map();
  for (const row of rows) {
    for (const entry of [...row.weak.map((value) => ({ value, weak: true })), ...row.title ? [{ value: row.title, weak: false }] : []]) {
      const entries = prefixes.get(entry.value.prefix) ?? [];
      if (!entries.some((other) => other.value.print === entry.value.print)) entries.push(entry);
      prefixes.set(entry.value.prefix, entries);
    }
  }
  const titles = /* @__PURE__ */ new Map();
  if (prefixes.size) for (const part of payload.parts) {
    for (let i = 0; i <= part.length - 8; i++) {
      const candidates = prefixes.get(digest(salt, "prefix", part.slice(i, i + 8)));
      if (!candidates) continue;
      for (const { value, weak } of candidates) {
        if (i + value.length > part.length) continue;
        const candidate = part.slice(i, i + value.length);
        if (weak) {
          if (await slowFingerprint(candidate, salt) === value.print) keyPrints.add(value.print);
        } else if (digest(salt, "title", candidate) === value.print && hasTitle(part, candidate)) {
          titles.set(value.print, candidate);
        }
      }
    }
  }
  const carried = /* @__PURE__ */ new Map();
  for (const row of rows) {
    const title = row.title && titles.get(row.title.print);
    if (!title && !(row.file && files.has(row.file)) && !carriesPrints(row.isKey, row.nameOnly, row.hashes, row.prints, { hashes, keyPrints })) continue;
    carried.set(row.id, { name: title || (row.isKey ? "Key" : SOURCE_NAMES[row.source]), level: row.level ?? "high" });
  }
  return carried;
}
async function waitForEarlierReads(dir, start) {
  const pending = [];
  for (const name of await readdir(dir)) {
    const match = /^indexing-(\d+)-[0-9a-f]{24}$/.exec(name);
    if (!match) continue;
    const at = Number(match[1]);
    if (at <= start && at >= start - 3e4) pending.push(join5(dir, name));
  }
  const deadline = Date.now() + 3e3;
  while (pending.length && Date.now() < deadline) {
    for (let i = pending.length - 1; i >= 0; i--) {
      if (!await lstat2(pending[i]).catch(() => void 0)) pending.splice(i, 1);
    }
    if (pending.length) await new Promise((resolve2) => setTimeout(resolve2, 25));
  }
}
async function indexCall(dir, callId, call, ctx, at, rules) {
  const pending = join5(dir, "indexing-" + at + "-" + randomBytes(12).toString("hex"));
  await writeFile(pending, "", { flag: "wx", mode: 384 });
  try {
    const take = await assessCall(call, ctx, at, rules);
    const rows = [];
    for (const item of take.items) {
      for (const part of take.evidence?.get(item.id) ?? [{ member: item }]) rows.push(evidenceRow(part.member, item, ctx.salt, part.hashes, part.prints));
    }
    await indexWeak(rows, call.resultText, ctx.salt);
    if (rows.length) await publish(join5(dir, "take-" + callId), JSON.stringify({ at, rows }));
    return take;
  } finally {
    await unlink(pending);
  }
}
async function previousRows(dir, start, own) {
  const rows = [];
  for (const file of await readdir(dir)) {
    if (!/^take-[0-9a-f]{32}$/.test(file) || file === own) continue;
    try {
      const take = JSON.parse(await readFile3(join5(dir, file), "utf8"));
      if (take.at <= start && Array.isArray(take.rows)) rows.push(...take.rows);
    } catch {
    }
  }
  return rows;
}
async function marker(dir, name) {
  try {
    await writeFile(join5(dir, name), "", { mode: 384, flag: "wx" });
    return true;
  } catch (error) {
    if (!existsError(error)) throw error;
    return false;
  }
}
async function keepActive(dir, at) {
  const path = join5(dir, "active");
  const info = await lstat2(path).catch(() => void 0);
  if (!info) await marker(dir, "active");
  else if (info.isFile() && at - info.mtimeMs >= ACTIVE_EVERY_MS) await utimes(path, at / 1e3, at / 1e3);
}
async function dataDirectory(base, pluginRoot, session) {
  if (!isAbsolute2(base)) return void 0;
  const root = await realpath(pluginRoot).catch(() => resolve(pluginRoot));
  const existing = async (dir2) => {
    try {
      return await realpath(dir2);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = resolve(dir2, "..");
      if (parent === dir2) throw error;
      return resolve(await existing(parent), dir2.slice(parent.length).replace(/^[/\\]/, ""));
    }
  };
  const target = await existing(resolve(base));
  if (target === root || target.startsWith(root + sep2)) return void 0;
  await mkdir(target, { recursive: true, mode: 448 });
  const dir = sessionDir(target, session);
  try {
    await mkdir(dir, { mode: 448 });
  } catch (error) {
    if (!existsError(error)) throw error;
  }
  return (await lstat2(dir)).isDirectory() ? dir : void 0;
}
async function observe(event, env) {
  if (typeof event.session_id !== "string" || !event.session_id) return;
  const label = event.hook_event_name;
  if (!HOOK_EVENTS.includes(String(label))) return;
  const at = Date.now();
  const dir = env.pluginData ? await dataDirectory(env.pluginData, env.pluginRoot, event.session_id).catch(() => void 0) : void 0;
  if (label !== "PreToolUse" && label !== "PostToolUse") {
    if (dir) await keepActive(dir, at);
    return;
  }
  const call = hookCall(event);
  if (!call?.id || typeof event.cwd !== "string") return;
  const ctx = { cwd: event.cwd, home: env.home, repoOf: () => void 0 };
  const memory = label === "PostToolUse" && sharedMemoryOp(call.tool);
  const failure = memory && call.isError ? "KITE: Call failed. No notes returned." : void 0;
  if (!dir && !memory) return;
  const rules = label === "PostToolUse" && !call.isError ? (await readPolicy(env.policyFile)).rules : RULES;
  const withoutStorage = async () => {
    if (!memory || failure) return failure;
    const take = await assessCall(call, { ...ctx, salt: randomBytes(32).toString("hex") }, at, rules);
    return memoryNotice(take.items);
  };
  if (!dir) return withoutStorage();
  try {
    const salt = await saltOf(dir);
    const callId = digest(salt, "call", call.id);
    const startFile = join5(dir, "start-" + callId);
    if (label === "PreToolUse") {
      await publish(startFile, String(at));
      return;
    }
    const start = Number(await readFile3(startFile, "utf8").catch(() => at));
    await unlink(startFile).catch(() => {
    });
    if (call.isError) return failure && await marker(dir, "judged-" + callId) ? failure : void 0;
    return await observeResult(dir, callId, call, { ...ctx, salt }, at, start, env, rules);
  } catch {
    return withoutStorage();
  }
}
async function observeResult(dir, callId, call, ctx, at, start, env, rules) {
  const { salt } = ctx;
  const provider = await readProvider(env.codexHome);
  const take = await indexCall(dir, callId, call, ctx, at, rules);
  const memory = sharedMemoryOp(call.tool);
  if (!memory && !take.items.some((item) => item.level === "high") && !take.payloads?.length) return;
  if (!await marker(dir, "judged-" + callId)) return;
  if (memory) return memoryNotice(take.items);
  const reads = [];
  for (const item of take.items) {
    if (item.level !== "high" || !await marker(dir, "read-" + digest(salt, "memory", memoryKey(item)))) continue;
    reads.push(readNotice(item));
  }
  const sends = [];
  if (take.payloads?.length) {
    await waitForEarlierReads(dir, start);
    const earlier = await previousRows(dir, start, "take-" + callId);
    for (const payload of take.payloads) {
      const place = placeOf(payload);
      for (const [id, { name, level }] of await matches(earlier, payload, salt)) {
        if (!raisesSendAlert(level, payload, provider, rules.policy)) continue;
        if (await marker(dir, "sent-" + digest(salt, "sent", id + "\n" + place))) sends.push(sendNotice(name, place));
      }
    }
  }
  return alertNotice(reads, sends);
}
function runtimeEnv() {
  const home = homedir();
  return {
    pluginData: process.env.PLUGIN_DATA,
    pluginRoot: process.env.PLUGIN_ROOT || fileURLToPath(new URL("../", import.meta.url)),
    codexHome: process.env.CODEX_HOME || join5(home, ".codex"),
    home,
    policyFile: policyPath(process.env, home)
  };
}

// src/hook.ts
var MAX_RECORD_BYTES = 16 * 1024 * 1024;
process.stdout.on("error", () => {
});
try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes <= MAX_RECORD_BYTES) chunks.push(chunk);
  }
  if (bytes <= MAX_RECORD_BYTES) {
    const event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    const env = runtimeEnv();
    const message = await observe(event, env);
    if (message) process.stdout.write(JSON.stringify({ systemMessage: message }) + "\n");
    if (HOOK_EVENTS.includes(event.hook_event_name)) pruneThreads(env.pluginData, event.session_id, env.pluginRoot);
  }
} catch {
}
/*! Bundled license information:

smol-toml/dist/error.js:
smol-toml/dist/util.js:
smol-toml/dist/date.js:
smol-toml/dist/primitive.js:
smol-toml/dist/extract.js:
smol-toml/dist/struct.js:
smol-toml/dist/parse.js:
smol-toml/dist/stringify.js:
smol-toml/dist/index.js:
  (*!
   * Copyright (c) Squirrel Chat et al., All rights reserved.
   * SPDX-License-Identifier: BSD-3-Clause
   *
   * Redistribution and use in source and binary forms, with or without
   * modification, are permitted provided that the following conditions are met:
   *
   * 1. Redistributions of source code must retain the above copyright notice, this
   *    list of conditions and the following disclaimer.
   * 2. Redistributions in binary form must reproduce the above copyright notice,
   *    this list of conditions and the following disclaimer in the
   *    documentation and/or other materials provided with the distribution.
   * 3. Neither the name of the copyright holder nor the names of its contributors
   *    may be used to endorse or promote products derived from this software without
   *    specific prior written permission.
   *
   * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
   * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
   * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
   * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
   * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
   * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
   * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
   * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
   * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
   * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
   *)
*/
