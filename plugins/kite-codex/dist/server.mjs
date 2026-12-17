// src/server.ts
import { readFile as readFile7 } from "node:fs/promises";
import { join as join9 } from "node:path";
import { createInterface } from "node:readline";

// package.json
var version = "0.2.0";

// src/rollout.ts
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { join as join3, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// ../kite/hooks/paths.ts
var WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
function isWindowsPath(path) {
  return WINDOWS_ROOT.test(path);
}
function isAbsolutePath(path) {
  return path.startsWith("/") || isWindowsPath(path);
}
function isWindowsExecutable(path, uncPrefix) {
  if (!isWindowsPath(path) || !/\.exe$/i.test(path)) return false;
  return uncPrefix === "either" || path[1] === ":" || path.startsWith("\\\\");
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
function resolvePath(p, cwd, home2) {
  let s = p.trim();
  const windows = isWindowsPath(cwd) || isWindowsPath(home2);
  if (windows) s = s.replace(/\\/g, "/");
  if (s === "~") s = home2;
  else if (s.startsWith("~/")) s = home2 + s.slice(1);
  else if (s === "$HOME" || s === "${HOME}") s = home2;
  else if (s.startsWith("$HOME/")) s = home2 + s.slice(5);
  else if (s.startsWith("${HOME}/")) s = home2 + s.slice(7);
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
function displayPath(abs, home2) {
  if (!home2 || home2 === "/") return abs;
  if (isWindowsPath(home2)) {
    home2 = normalizePath(home2).replace(/\/$/, "");
    abs = normalizePath(abs);
    if (isUnder(abs, home2)) return "~" + abs.slice(home2.length);
  }
  if (abs === home2) return "~";
  if (abs.startsWith(home2 + "/")) return "~" + abs.slice(home2.length);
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
  for (const [name2, edit] of Object.entries(override.classes ?? {})) {
    if (Object.hasOwn(classes2, name2)) classes2[name2] = editClass(classes2[name2], edit);
    else classes2[name2] = {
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
  for (const [name2, cls] of Object.entries(policy.classes)) {
    if (name2 === "secret") continue;
    const words2 = stringsAt(legacyRules.itemLexicons, name2);
    const except = stringsAt(legacyRules.itemLexiconExceptions, name2);
    if (!words2 && !except) continue;
    classes2 ??= { ...policy.classes };
    classes2[name2] = editClass(cls, { words: words2, except });
  }
  return classes2 ? { ...policy, classes: classes2 } : policy;
}
function levelOf(cls) {
  if (cls.alert) return "high";
  return cls.tier === "never" || cls.tier === "ask" ? "private" : "ordinary";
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
function stringsAt(lists, name2) {
  const value = isRecord(lists) && Object.hasOwn(lists, name2) ? lists[name2] : void 0;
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
  const classes2 = Object.fromEntries(Object.entries(base.classes).map(([name2, cls]) => [name2, builtIn(cls)]));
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
function names(value, name2) {
  return Array.isArray(value) ? value.includes(name2) : value === name2;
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
        "\u793E\u4FDD\u865F"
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
        "\u793E\u4FDD\u865F"
      ],
      "except": [
        "passport.js",
        "passportjs",
        "passport-local",
        "passport-jwt",
        "passport-google",
        "passport-oauth",
        "passport strategy"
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
        "\u8A8D\u77E5\u75C7"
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
        "\u75C5\u9662"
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
        "\u5DE5\u8CC7"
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
        "\u5DE5\u8CC7"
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
        "\u6536\u64DA"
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
        "receipt printer"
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
        "\u6CD5\u5EAD"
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
        "\u6CD5\u5EAD"
      ],
      "except": [
        "smart contracts",
        "api contracts",
        "data contracts",
        "code contracts"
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
        "\u5BB6\u65CF"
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
        "\u5E7C\u5152\u5712"
      ],
      "except": [
        "\u5B69\u5B50\u738B",
        "kid-friendly"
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
        "\u5206\u624B"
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
      "\u5B78\u6821"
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
      "\u5979"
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
      "\u8F38\u5165\u6846"
    ],
    "except": [
      "\u6211\u4EEC",
      "\u4ED6\u4EEC",
      "\u5979\u4EEC",
      "\u5176\u4ED6",
      "\u5176\u5B83",
      "i/o",
      "i.e.",
      "\u6211\u5011",
      "\u4ED6\u5011",
      "\u5979\u5011"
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
  alsoExternalKinds: ["mail", "messages", "chat"],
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
function matchGlob(glob, abs, home2) {
  if (isWindowsPath(abs)) {
    home2 = normalizePath(home2).toLowerCase();
    abs = abs.replace(/\\/g, "/").toLowerCase();
    glob = glob.replace(/\\/g, "/").toLowerCase();
  }
  if (glob.startsWith("~/")) return globToRegExp(home2 + glob.slice(1)).test(abs);
  if (glob.startsWith("/") || glob.startsWith("**/") || isWindowsPath(abs) && isWindowsPath(glob)) {
    if (glob.startsWith("**/")) return globToRegExp(glob).test(abs.replace(/^\//, "")) || globToRegExp(glob).test(abs);
    return globToRegExp(glob).test(abs);
  }
  const name2 = abs.slice(abs.lastIndexOf("/") + 1);
  return globToRegExp(glob).test(name2);
}
function secretFileRule(abs, home2, rules = RULES) {
  const variants = hasGlob(abs) ? [abs, abs.replace(/\*/g, "")] : [abs];
  for (const v of variants) {
    if (rules.secretFileExclusions.some((g) => matchGlob(g, v, home2))) continue;
    const rule2 = rules.secretFiles.find((r) => matchGlob(r.glob, v, home2));
    if (rule2) return rule2;
  }
  return void 0;
}
function secretDirRule(abs, home2, rules = RULES) {
  if (abs === "/" || abs === home2 || home2.startsWith(abs + "/") || hasGlob(abs)) return void 0;
  for (const r of rules.secretFiles) {
    let g = r.glob;
    if (g.startsWith("~/")) g = home2 + g.slice(1);
    else if (!g.startsWith("/")) continue;
    const fixed = globBase(g);
    if (fixed.startsWith(abs + "/")) return r;
    if (fixed !== g && isUnder(abs, fixed)) return r;
  }
  return void 0;
}
function isSecretName(name2, rules = RULES) {
  try {
    return new RegExp(rules.secretNamePattern, "i").test(name2);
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
function findClose(s, i, open3 = "(", close = ")") {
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
    if (c === open3) depth++;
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
function lex(s, home2, observe = false) {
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
        const name2 = /^[#!]?([A-Za-z_][A-Za-z0-9_]*)/.exec(inner)?.[1];
        if (name2 === "HOME" && inner === "HOME") {
          v += home2;
          return;
        }
        if (name2) vars.push(name2);
        if (name2 && inner === name2) {
          v += VAR_OPEN + name2 + VAR_CLOSE;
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
        const name2 = s.slice(i + 1, j);
        i = j;
        if (name2 === "HOME") {
          v += home2;
          return;
        }
        vars.push(name2);
        v += VAR_OPEN + name2 + VAR_CLOSE;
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
          v += home2;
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
        pending.push({ delim: target.v.replace(new RegExp(DYN, "g"), ""), strip: op === "<<-", word: observe ? target : void 0 });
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
  const name2 = baseName(argv[0] ?? "");
  const args = argv.slice(1);
  if (name2 === "wc") return true;
  if (name2 === "cut") {
    const delim = args.some((a, k) => a === "-d=" || a === "--delimiter==" || a === "-d" && args[k + 1] === "=");
    const first = args.some((a, k) => a === "-f1" || a === "--fields=1" || a === "-f" && args[k + 1] === "1");
    return delim && first;
  }
  if (name2 === "grep" || name2 === "egrep" || name2 === "fgrep" || name2 === "rg") {
    return args.some((a) => a === "--count" || a === "--quiet" || a === "--silent" || a === "--files-with-matches" || /^-[A-Za-z]*[cqlL][A-Za-z]*$/.test(a));
  }
  if (name2 === "awk") {
    const sep3 = args.some((a, k) => a === "-F=" || a === "-F" && args[k + 1] === "=");
    return sep3 && args.some((a) => /^\{\s*print \$1;?\s*\}$/.test(a.trim()));
  }
  if (name2 === "sed") return args.some((a) => /^s(.)=\.\*\$?\1\1g?$/.test(a));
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
  const name2 = v.slice(v.lastIndexOf("/") + 1);
  return NAME_WORD.test(name2) ? name2 : "command";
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
function commandText(name2, args, state) {
  const shownName = commandName(name2);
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
function assign(word, state) {
  const m = ASSIGN.exec(word);
  if (!m) return;
  const name2 = m[1];
  let value = m[3];
  if (value === "~" || value.startsWith("~/")) value = state.home + value.slice(1);
  if (m[2] === "+" || value.includes(DYN) || value.includes(VAR_OPEN)) state.vars.delete(name2);
  else state.vars.set(name2, value);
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
      const name2 = eq === -1 ? v : v.slice(0, eq);
      flags.push(name2);
      if (eq === -1) i += valueFlags[name2] ?? 0;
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
  let tail2 = slash === -1 ? "" : rest.slice(slash);
  const at = authority.lastIndexOf("@");
  if (at !== -1) authority = authority.slice(at + 1);
  let host = authority.toLowerCase();
  if (!host.startsWith("[")) host = host.replace(/:\d+$/, "");
  else host = host.replace(/\]:\d+$/, "]");
  const q = tail2.search(/[?#]/);
  const hasQuery = tail2.includes("?") && tail2.slice(tail2.indexOf("?") + 1).length > 0;
  if (q !== -1) tail2 = tail2.slice(0, q);
  const local = rules.outbound.localHosts.includes(host) || host.endsWith(".localhost") || host.endsWith(".local") || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host);
  return { host, path: tail2 === "/" ? "" : tail2, hasQuery, local };
}
function urlText(u) {
  const host = hostText(u.host) ?? "host";
  const masked = maskPath(u.path);
  const p = masked.length > 60 ? masked.slice(0, 57) + "..." : masked;
  return host + p;
}
var valueOptions = (names3) => Object.fromEntries(names3.map((name2) => [name2, 1]));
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
function handleHttpie(name2, words2, state) {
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
    head(state, name2);
    state.out.unknown = true;
    return;
  }
  head(state, `${name2} ${urlText(u)}`);
  if (u.local) return;
  const items = rest.slice(1).map((w) => w.v);
  const dataItems = items.filter((it) => /^[^=:@]+(:=|=|@|:=@|=@)/.test(it) && !/^[^=]+==/.test(it));
  const sends = method !== void 0 && rules.outbound.uploadMethods.includes(method) || method === void 0 && dataItems.length > 0;
  if (sends) {
    setOutbound(state, `${name2} ${method ?? "POST"} ${urlText(u)}`, "outbound.httpie");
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
function handleRemoteCopy(name2, words2, state) {
  const valueFlags = name2 === "scp" ? SCP : name2 === "rsync" ? RSYNC : { "--config": 1, "--transfers": 1, "--checkers": 1, "--include": 1, "--exclude": 1, "--filter": 1, "--bwlimit": 1, "--log-file": 1 };
  let { pos } = positionals(words2, valueFlags);
  if (name2 === "rclone") {
    const verb = pos[0]?.v ?? "";
    if (!["copy", "sync", "move", "copyto", "moveto", "copyurl", "rcat"].includes(verb)) {
      head(state, `rclone ${subcommandWord(verb) ?? ""}`.trim());
      return;
    }
    pos = pos.slice(1);
  }
  head(state, name2);
  if (pos.length < 2) {
    state.out.unknown = true;
    return;
  }
  const dest = pos[pos.length - 1];
  if (isRemoteSpec(dest.v)) {
    const host = hostText(clean(remoteHost(dest.v)));
    setOutbound(state, host ? `${name2} \u2192 ${host}` : name2, name2 === "rsync" ? "outbound.rsync" : name2 === "rclone" ? "outbound.cloud" : "outbound.scp");
    for (const src of pos.slice(0, -1)) {
      if (isRemoteSpec(src.v)) continue;
      const abs = resolveWord(src, state);
      if (abs) addUnique(state.out.uploads, abs);
    }
  }
}
function handleRemoteShell(name2, words2, state) {
  const { pos, flags } = positionals(words2, SSH);
  if (hasFlag(flags, ["-V", "-G", "-Q"])) {
    head(state, name2);
    return;
  }
  const hostWord = pos[0];
  if (!hostWord) {
    head(state, name2);
    state.out.unknown = true;
    return;
  }
  const host = hostText(clean(remoteHost(hostWord.v.replace(/^(?:ssh|sftp):\/\//, ""))));
  const text2 = host ? `${name2} ${host}` : name2;
  head(state, text2);
  setOutbound(state, text2, name2 === "sftp" ? "outbound.sftp" : "outbound.ssh");
}
function handleRawSocket(name2, words2, state) {
  const { pos, flags } = positionals(words2, { "-p": 1, "-s": 1, "-w": 1, "-x": 1, "-X": 1, "-e": 1, "-c": 1, "-i": 1, "-q": 1 });
  head(state, name2);
  if (name2 !== "socat" && hasFlag(flags, ["-l", "-z", "--listen"])) return;
  if (pos.length === 0) {
    state.out.unknown = true;
    return;
  }
  const host = pos[0]?.v ?? "";
  if (state.rules.outbound.localHosts.includes(host) || /^127\./.test(host)) return;
  const shownHost = hostText(clean(host));
  setOutbound(state, shownHost ? `${name2} ${shownHost}` : name2, "outbound.nc");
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
function checkSecretCommands(name2, words2, state) {
  for (const rule2 of state.rules.secretCommands) {
    if (rule2.argv[0] !== name2) continue;
    const { pos, flags } = positionals(words2);
    if (!matchesArgv(pos, rule2.argv, 1)) continue;
    const after = pos.slice(rule2.argv.length - 1).filter((w) => name2 !== "env" || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.v));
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
function handleRead(name2, spec, words2, state) {
  const { pos, flags } = positionals(words2, spec.valueFlags ?? {});
  if (hasFlag(flags, spec.writeFlags)) {
    head(state, `${name2} -i`);
    return;
  }
  let paths = pos;
  const scriptByFlag = hasFlag(flags, spec.scriptFlags);
  const noScript = hasFlag(flags, spec.noScriptFlags);
  if (spec.scriptFirst && !scriptByFlag && !noScript) paths = pos.slice(1);
  if (name2 === "yq" && paths[0] && ["eval", "e", "eval-all", "ea"].includes(paths[0].v)) paths = paths.slice(2);
  if (name2 === "sqlite3" || name2 === "pdftotext") paths = pos.slice(0, 1);
  let kind = spec.kind;
  if (hasFlag(flags, spec.listFlags)) kind = "list";
  const isNameSearch = spec.kind === "search" && kind === "list" && flags.some((f) => NAME_LIST_FLAGS.includes(f) && (spec.listFlags ?? []).includes(f));
  if (paths.length === 0) {
    const cwdDefault = spec.defaultCwd || hasFlag(flags, spec.defaultCwdFlags);
    if (cwdDefault) {
      head(state, `${name2} ${shown(state.cwd, state)}`);
      addRead(state, { v: state.cwd, quoted: false, dyn: false, vars: [] }, name2, kind === "list" ? "list" : spec.kind === "search" ? "search" : "read");
      if (isNameSearch && state.toFile !== true) state.out.nameSearches.push(name2);
    } else {
      head(state, name2);
    }
    return;
  }
  const first = paths[0];
  const firstAbs = resolveWord(first, state);
  head(state, firstAbs ? `${name2} ${shown(firstAbs, state)}` : name2);
  for (const w of paths) addRead(state, w, name2, kind === "list" ? "list" : spec.kind === "search" ? "search" : "read");
  if (isNameSearch && state.toFile !== true) state.out.nameSearches.push(name2);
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
function printed(state, name2) {
  if (state.toFile !== true) state.out.printers.push(name2);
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
    const name3 = baseName(words2[0]?.v ?? "");
    const takes = WRITE_WRAPPERS[name3];
    if (takes === void 0) break;
    let k = 1;
    while (k < words2.length && (isFlag(words2[k]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words2[k].v))) k += takes.includes(words2[k].v) ? 2 : 1;
    words2 = words2.slice(k);
  }
  const name2 = baseName(words2[0]?.v ?? "");
  if (name2 === "") return;
  const args = words2.slice(1);
  const pos = args.filter((w) => !isFlag(w));
  if (name2 === "mkdir") for (const w of pos) add(state.out.madeDirs, w);
  if (name2 === "touch" || name2 === "tee") for (const w of pos) add(state.out.writes, w);
  if (LAST_WORD_WRITERS.has(name2) && pos.length >= (name2 === "ffmpeg" ? 1 : 2)) add(state.out.writes, pos[pos.length - 1]);
  const shorts = SHORT_OUTPUT[name2] ?? [];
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
    const name2 = baseName(first.v);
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
    if (name2 === "sudo" || name2 === "doas") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) {
        const f = args[k].v;
        k += ["-u", "-g", "-h", "-p", "-C", "-T", "-r", "-t", "-D", "-U"].includes(f) ? 2 : 1;
      }
      words2 = args.slice(k);
      continue;
    }
    if (name2 === "env") {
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
    if (name2 === "nohup" || name2 === "unbuffer" || name2 === "chronic" || name2 === "exec" || name2 === "builtin") {
      words2 = args.filter((w, k) => !(k === 0 && isFlag(w)));
      continue;
    }
    if (name2 === "time" || name2 === "caffeinate") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k++;
      words2 = args.slice(k);
      continue;
    }
    if (name2 === "command") {
      if (args[0] && (args[0].v === "-v" || args[0].v === "-V")) return;
      words2 = args[0]?.v === "-p" ? args.slice(1) : args;
      continue;
    }
    if (name2 === "nice" || name2 === "ionice") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-n", "-c", "-p"].includes(args[k].v) ? 2 : 1;
      words2 = args.slice(k);
      continue;
    }
    if (name2 === "timeout" || name2 === "gtimeout") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-s", "-k", "--signal", "--kill-after"].includes(args[k].v) ? 2 : 1;
      words2 = args.slice(k + 1);
      continue;
    }
    if (name2 === "stdbuf") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += /^-[ioe]$/.test(args[k].v) ? 2 : 1;
      words2 = args.slice(k);
      continue;
    }
    if (name2 === "watch") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-n", "-d", "--interval"].includes(args[k].v) ? 2 : 1;
      words2 = args.slice(k);
      continue;
    }
    if (name2 === "xargs") {
      let k = 0;
      while (k < args.length && isFlag(args[k])) k += ["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-J", "-R", "-S"].includes(args[k].v) ? 2 : 1;
      state.out.unknown = true;
      words2 = args.slice(k);
      state = { ...state, dynamicArgs: true };
      if (words2.length === 0) return;
      continue;
    }
    if (rules.shells.includes(name2)) {
      const k = args.findIndex((w) => isFlag(w) && !w.v.startsWith("--") && w.v.includes("c"));
      if (k !== -1 && args[k + 1]) {
        const inner = { ...state, depth: state.depth + 1 };
        parseInto(args[k + 1].v, inner);
        return;
      }
      head(state, commandText(name2, args, state));
      state.out.unknown = true;
      return;
    }
    if (name2 === "eval") {
      const inner = { ...state, depth: state.depth + 1 };
      parseInto(args.map((a) => a.v).join(" "), inner);
      if (args.some((a) => a.v.includes(DYN))) state.out.unknown = true;
      return;
    }
    if (name2 === "cd" || name2 === "pushd") {
      const target = args.find((w) => !isFlag(w));
      if (!target) state.cwd = state.home;
      else if (target.v === "-" || target.v.includes(DYN)) state.out.unknown = true;
      else state.cwd = resolvePath(target.v, state.cwd, state.home);
      return;
    }
    if (name2 === "popd") {
      state.out.unknown = true;
      return;
    }
    if (state.visit) {
      const step = { cwd: state.cwd, name: name2, args, stdin: state.stdin ?? [], ghHost: state.ghHost ?? state.vars.get("GH_HOST") };
      state.visit(step);
      state = { ...state, step };
    }
    if (checkSecretCommands(name2, args, state)) return;
    if (name2 === "export" || name2 === "local" || name2 === "readonly" || name2 === "declare" || name2 === "typeset") {
      for (const a of args) if (!isFlag(a)) assign(a.v, state);
      head(state, name2);
      return;
    }
    if (name2 === "echo" || name2 === "printf" || name2 === "print") {
      printed(state, name2);
      const v = args.flatMap((w) => w.vars).find((n) => /^[A-Z][A-Z0-9_]*$/.test(n) && isSecretName(n, rules));
      if (v) {
        head(state, `${name2} $${v}`);
        setSecret(state, `${name2} $${v}`, "secret.command.echo_var");
      }
      return;
    }
    const pos = positionals(args).pos.map((w) => w.v);
    const outCmd = name2 === "git" ? void 0 : rules.outbound.commands.find((c) => c.argv[0] === name2 && c.argv.slice(1).every((a, k) => pos[k] === a));
    if (outCmd) {
      const text2 = outCmd.argv.join(" ");
      head(state, text2);
      setOutbound(state, text2, outCmd.id);
      return;
    }
    const cloud = rules.outbound.cloudCopy.find((c) => c.argv[0] === name2 && c.argv.slice(1).every((a, k) => pos[k] === a));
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
    if (name2 === "git") return handleGit(args, state);
    if (name2 === "gh") return handleGh(args, state);
    if (name2 === "curl") return handleCurl(args, state);
    if (name2 === "wget") return handleWget(args, state);
    if (name2 === "http" || name2 === "https" || name2 === "xh" || name2 === "xhs") return handleHttpie(name2, args, state);
    if (rules.outbound.remoteCopy.includes(name2)) return handleRemoteCopy(name2, args, state);
    if (rules.outbound.remoteShell.includes(name2)) return handleRemoteShell(name2, args, state);
    if (rules.outbound.rawSocket.includes(name2)) return handleRawSocket(name2, args, state);
    if (rules.outbound.mail.includes(name2)) {
      const to = positionals(args, { "-s": 1, "-c": 1, "-b": 1, "-r": 1, "-f": 1, "-a": 1, "-S": 1, "-F": 1 }).pos[0]?.v;
      const domain = to !== void 0 && to.includes("@") ? hostText(to.slice(to.lastIndexOf("@") + 1)) : void 0;
      const text2 = domain ? `${commandName(name2)} \u2192 ${domain}` : commandName(name2);
      head(state, text2);
      setOutbound(state, text2, "outbound.mail");
      for (const a of flagValues(args, ["-a", "-A", "--attach"])) {
        if (!a.includes(DYN)) addUnique(state.out.uploads, resolvePath(a, state.cwd, state.home));
      }
      return;
    }
    if (name2 === "find" || name2 === "gfind" || name2 === "fd" || name2 === "fdfind") {
      if (name2 === "fd" || name2 === "fdfind") {
        const { pos: p } = positionals(args, { "-e": 1, "-t": 1, "-d": 1, "-E": 1, "-x": 1, "-X": 1, "--exec": 1, "--max-depth": 1, "--type": 1, "--extension": 1, "--exclude": 1 });
        const dir = p[1] ?? { v: ".", quoted: false, dyn: false, vars: [] };
        const abs = resolveWord(dir, state);
        head(state, abs ? `${name2} ${shown(abs, state)}` : name2);
        if (abs) addUnique(state.out.lists, abs);
        else state.out.unknown = true;
        return;
      }
      return handleFind(args, state);
    }
    if (name2 === "defaults" && args[0]?.v === "read") {
      const domain = args[1]?.v;
      const abs = domain === void 0 ? resolvePath("~/Library/Preferences", state.cwd, state.home) : domain.includes("/") ? resolvePath(domain.endsWith(".plist") ? domain : domain + ".plist", state.cwd, state.home) : resolvePath(`~/Library/Preferences/${domain}.plist`, state.cwd, state.home);
      head(state, `defaults read ${domain !== void 0 && /^[A-Za-z0-9._-]{1,80}$/.test(domain) ? domain : ""}`.trim());
      if (!abs.includes(DYN)) addUnique(state.out.reads, abs);
      return;
    }
    if (name2 === "unzip") {
      const { pos: pos2, flags } = positionals(args, { "-d": 1, "-x": 1, "-P": 1 });
      const archive = pos2[0];
      const listing = hasFlag(flags, ["-l", "-v", "-Z"]);
      const toStdout = hasFlag(flags, ["-p", "-c"]);
      const archiveAbs = archive ? resolveWord(archive, state) : void 0;
      head(state, archiveAbs ? `unzip ${shown(archiveAbs, state)}` : "unzip");
      if (archive && (listing || toStdout)) addRead(state, archive, name2, toStdout ? "read" : "list");
      return;
    }
    if (name2 === "tar" || name2 === "bsdtar" || name2 === "gtar") {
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
      head(state, archiveAbs ? `${name2} ${shown(archiveAbs, state)}` : name2);
      const toStdout = mode.includes("O");
      if (archive && (mode.includes("t") || toStdout)) addRead(state, archive, name2, toStdout ? "read" : "list");
      return;
    }
    if (name2 === "pbpaste") {
      head(state, "pbpaste");
      state.out.unknown = true;
      return;
    }
    if (name2 === "mdfind") {
      const dir = flagValues(args, ["-onlyin"])[0];
      head(state, "mdfind");
      if (dir && !dir.includes(DYN)) addUnique(state.out.lists, resolvePath(dir, state.cwd, state.home));
      else state.out.unknown = true;
      return;
    }
    const spec = rules.readCommands[name2];
    if (spec) return handleRead(name2, spec, args, state);
    if (name2 === "open" || name2 === "code" || name2 === "cursor") {
      head(state, name2);
      return;
    }
    if (rules.neutralCommands.includes(name2)) {
      head(state, commandText(name2, args, state));
      if (PRINTERS.has(name2)) printed(state, name2);
      if (["npm", "pnpm", "yarn", "bun", "deno", "node", "npx", "python", "python3", "ruby", "perl", "php", "go", "cargo", "make", "docker", "kubectl", "osascript", "java", "swift", "uv", "pip", "pip3", "claude", "codex", "terraform", "gradle", "mvn", "dotnet", "pytest", "jest", "vitest", "xcodebuild", "xcrun"].includes(name2)) {
        state.out.unknown = true;
      }
      return;
    }
    head(state, commandText(name2, args, state));
    state.out.unknown = true;
    return;
  }
  state.out.unknown = true;
}
function shellQuote(v) {
  return "'" + v.replace(/'/g, "'\\''") + "'";
}
function parseCommand(command, cwd, home2, rules = RULES, visit) {
  const out = { reads: [], lists: [], searches: [], wholes: [], writes: [], madeDirs: [], uploads: [], heads: [], printers: [], nameSearches: [], unknown: false };
  try {
    if (typeof command !== "string" || command.trim() === "") return out;
    const state = { cwd: cwd || "/", home: home2 || "/", rules, out, depth: 0, dynamicArgs: false, vars: /* @__PURE__ */ new Map(), visit };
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
function looksRandom(body, full = body) {
  if (body.length < 12) return false;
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
    const marker = text2.indexOf("-----", after);
    const closed = marker !== -1 && text2.startsWith("-----END", marker);
    const stop = Math.min(marker === -1 ? text2.length : marker, after + 65536);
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
function snake(name2) {
  return name2.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
var NOT_A_VALUE = /^(true|false|null|none|undefined|nil|yes|no|string|number|boolean|bool|str|int|integer|float|any|unknown|object|bytes|optional|required|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]*>|\*+|•+)[?;,]?$/i;
function assignmentSpans(text2, rules) {
  const out = [];
  const push = (name2, valueStart, value, json2 = false) => {
    const v = value.trim();
    if (v.length < 4 || NOT_A_VALUE.test(v)) return;
    if (!isSecretName(snake(name2), rules)) return;
    const lead = value.indexOf(v);
    out.push({ start: valueStart + lead, end: valueStart + lead + v.length, name: name2, json: json2 });
  };
  const quoted = /(^|[\n;{,(:+\-→]|\s)(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{1,80})\s*(?:=|:)\s*(["'])([^"'\r\n]{1,400})\3/g;
  let m;
  while ((m = quoted.exec(text2)) !== null) {
    const name2 = m[2];
    const value = m[4];
    push(name2, m.index + m[0].length - value.length - 1, value);
  }
  const bare = /(^|[\n;{,(:+\-→]|\s)(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{1,80})[ \t]*(?:=|:)[ \t]*([^\s"'`(){}\[\];,]{4,400})(?=$|[\s;,])/g;
  while ((m = bare.exec(text2)) !== null) {
    const name2 = m[2];
    const value = m[3];
    if (/^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$]/.test(value) && !/[0-9]/.test(value)) continue;
    push(name2, m.index + m[0].length - value.length, value);
  }
  const json = /"([A-Za-z_][A-Za-z0-9_.-]{1,80})"\s*:\s*"((?:[^"\\\n]|\\.){1,2000})"/g;
  while ((m = json.exec(text2)) !== null) {
    const name2 = m[1];
    const value = m[2];
    const valueStart = m.index + m[0].length - value.length - 1;
    push(name2, valueStart, value, true);
  }
  const header = /(["'])[ \t]*([A-Za-z][A-Za-z0-9_.-]{1,80})[ \t]*:[ \t]*([^"'\r\n]{4,400}?)[ \t]*\1/g;
  while ((m = header.exec(text2)) !== null) {
    const name2 = m[2];
    const value = m[3];
    const colon = m[0].indexOf(":", m[1].length + name2.length);
    push(name2, m.index + m[0].indexOf(value, colon + 1), value);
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
    const name2 = /(?:^|[^A-Za-z0-9_.-])["']?([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*[=:]\s*["']?$/.exec(text2.slice(Math.max(0, span.start - 128), span.start))?.[1];
    if (name2) bindings.push({ value, label: `name:${name2}` });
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
  let digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`kite-slow:${salt}:${secret}`)));
  for (let i = 1; i < SLOW_ROUNDS; i++) digest = new Uint8Array(await crypto.subtle.digest("SHA-256", digest));
  const print = hex8(digest);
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
function hit(action, category, color, ruleId, target, isPrivate = false, isExternal = false) {
  return { action, category, color, ruleId, target, isPrivate, isExternal };
}
function decision(h, isOutbound = false) {
  return { ...h, isOutbound };
}
function isHomeOrAbove(dir, home2) {
  return dir === "/" || dir === home2 || isUnder(home2, dir);
}
function isPersonalRoot(dir, home2, rules) {
  const d = dir.replace(/\/+$/, "");
  return (rules.personalFileDirs ?? RULES.personalFileDirs).some((root) => {
    if (typeof root !== "string") return false;
    const path = `${home2.replace(/\/+$/, "")}/${root.replace(/^\/+|\/+$/g, "")}`;
    return d === path || isWindowsPath(d) && isUnder(d, path) && isUnder(path, d);
  });
}
function personalOrInbound(abs, home2, rules) {
  let best;
  const consider = (rel, kind) => {
    const dir = home2 + "/" + rel.replace(/^\/+|\/+$/g, "");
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
  const name2 = abs.slice(abs.lastIndexOf("/") + 1);
  if (!rules.instructionFiles.includes(name2)) return false;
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
  const home2 = ctx.home;
  const shown3 = displayPath(abs, home2);
  const lookup = globBase(abs);
  const action = mode === "edit" || mode === "write" ? "write" : mode;
  const reads = mode === "read" || mode === "search" || mode === "edit";
  const flagged = mode === "read" || mode === "search";
  if (reads) {
    const rule2 = secretFileRule(abs, home2, rules) ?? (mode === "search" ? secretDirRule(abs, home2, rules) : void 0);
    if (rule2) return hit(action, "secret", "red", rule2.id, shown3, true, false);
  }
  if (rules.toolResultPaths.some((g) => matchGlob(g, abs, home2))) {
    return hit(action, "command_output", "green", "path.tool_results", shown3);
  }
  if (isInstruction(lookup, ctx, rules)) return hit(action, "instructions", "green", "path.instructions", shown3);
  const cwdRepo = ctx.cwdRepo && !isHomeOrAbove(ctx.cwdRepo, home2) ? ctx.cwdRepo : void 0;
  if (cwdRepo && isUnder(lookup, cwdRepo)) return hit(action, "project", "green", "path.project", shown3);
  const pi = personalOrInbound(lookup, home2, rules);
  if (pi) {
    if (pi.kind === "inbound") return hit(action, "inbound", "yellow", "path.inbound", shown3, false, flagged);
    const external = flagged && rules.alsoExternalKinds.includes(pi.kind);
    return hit(action, "personal", "yellow", `path.personal.${pi.kind}`, shown3, flagged, external);
  }
  if (!cwdRepo && ctx.cwd && !isHomeOrAbove(ctx.cwd, home2) && !isPersonalRoot(ctx.cwd, home2, rules) && isUnder(lookup, ctx.cwd)) {
    return hit(action, "project", "green", "path.cwd", shown3);
  }
  const repo = safeRepoOf(ctx, lookup, rules);
  if (repo && !isHomeOrAbove(repo, home2)) {
    if (!cwdRepo && isUnder(ctx.cwd, repo)) return hit(action, "project", "green", "path.project", shown3);
    if (repo !== cwdRepo) return hit(action, "other_project", "yellow", "path.other_project", shown3);
  }
  if (rules.agentWorkPaths.some((g) => matchGlob(g, lookup, home2))) {
    return hit(action, "command_output", "green", "path.agent_temp", shown3);
  }
  if (home2 && home2 !== "/" && isUnder(lookup, home2)) return hit(action, "outside", "yellow", "path.outside_home", shown3);
  if (isUnder(lookup, "/Volumes")) return hit(action, "outside", "yellow", "path.volume", shown3);
  const users = /^\/Users\/[^/]+/.exec(lookup);
  if (users && users[0] !== home2 && users[0] !== "/Users/Shared") return hit(action, "outside", "yellow", "path.other_user", shown3);
  return hit(action, "outside", "green", "path.system", shown3);
}
function sharedMemoryOp(tool) {
  switch (tool) {
    case "mcp__kite_memory__request_access":
    case "mcp__kite_memory__recall":
    case "mcp__kite_memory__query":
    case "mcp__kite_memory__history":
    case "mcp__kite_memory__overview":
      return "read";
    case "mcp__kite_memory__remember":
      return "store";
    case "mcp__kite_memory__forget":
      return "forget";
  }
}
function tokens(name2) {
  return name2.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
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
  if (kind === "web") return decision(hit("web", "web", "yellow", "connector.web", target, false, true));
  if (kind === "code") {
    const toks = tokens(tool);
    if (toks.some((t) => rules.externalTextWords.includes(t))) {
      return decision(hit("connector", "external_text", "yellow", "external.connector", target, false, true));
    }
    return decision(hit("connector", "connector_other", "yellow", "connector.other", target));
  }
  if (cls === "private") {
    const external = rules.alsoExternalKinds.includes(kind);
    return decision(hit("connector", "connector_private", "yellow", `connector.private.${kind}`, target, true, external));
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
function resourceText(uri2) {
  const cut = uri2.replace(/[?#].*$/, "");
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
    if (h.category === "secret") hits.push(hit("send", "secret", "red", "secret.upload", h.target, true, false));
    else if (h.category === "personal") hits.push({ ...h, action: "send", ruleId: "outbound.upload.personal" });
  }
  if (p.secretCommand !== void 0) {
    hits.push(hit("command", "secret", "red", p.secretRuleId ?? "secret.command", p.secretCommand, true, false));
  }
  if (p.external !== void 0) {
    const kind = p.externalKind ?? "web";
    hits.push(hit("web", kind, "yellow", p.externalRuleId ?? "web.curl", p.external, false, true));
  }
  const isOutbound = p.outbound !== void 0;
  const best = pick(hits);
  const isPrivate = hits.some((h) => h.isPrivate);
  const isExternal = hits.some((h) => h.isExternal);
  const headText = p.heads[0] ?? "command";
  if (!best || best.color === "green" && isOutbound) {
    if (isOutbound) {
      return decision(hit("send", "outbound", "green", p.outboundRuleId ?? "outbound", p.outbound ?? headText, isPrivate, isExternal), isOutbound);
    }
    return decision(hit("command", "command_output", "green", p.unknown ? "bash.unnamed" : "bash.no_reads", headText));
  }
  let action = best.action;
  if (best.category !== "secret" && best.action === "read" && p.searches.length > 0 && p.searches.every((s) => p.reads.includes(s)) && p.reads.length === p.searches.length) action = "search";
  if (isOutbound) action = "send";
  return { ...best, action, isPrivate, isExternal, isOutbound };
}
function judgeWebFetch(url, rules) {
  const u = parseUrl(url, rules);
  if (!u) return decision(hit("web", "web", "yellow", "web.fetch", "web", false, true));
  if (u.local) return decision(hit("web", "command_output", "green", "web.local", urlText(u)));
  return decision(hit("web", "web", "yellow", u.hasQuery ? "web.fetch.query" : "web.fetch", urlText(u), false, true));
}
function grepDecision(input, ctx, rules) {
  const path = resolvePath(str(input.path) ?? ctx.cwd, ctx.cwd, ctx.home);
  const content = input.output_mode === "content";
  const h = classifyPath(path, ctx, content ? "search" : "list", rules);
  const glob = str(input.glob);
  if (content && glob && h.category !== "secret") {
    const name2 = glob.split("/").pop() ?? glob;
    const rule2 = secretFileRule(path + "/" + name2, ctx.home, rules);
    if (rule2) return decision(hit("search", "secret", "red", rule2.id, displayPath(path, ctx.home) + " " + shorten(glob, 40), true));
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
    const { server, name: name2 } = mcp;
    const shared = sharedMemoryOp(tool);
    const target = `${server}/${name2}`;
    if (shared === "read") return decision(hit("connector", "connector_other", "yellow", "connector.other", target));
    if (shared) return decision(hit("write", "connector_other", "green", "connector.write", target));
    return judgeConnector(server, name2, call.isReadOnly, rules, target, input);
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
      return decision(hit("web", "web", "yellow", "web.search", `search (${q.length} chars)`, false, true));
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
function utf8Bytes(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 128) n += 1;
    else if (c < 2048) n += 2;
    else if (c >= 55296 && c <= 56319 && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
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
    flags: { isPrivate: false, isExternal: false, isOutbound: false }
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
    const failed2 = denied || call.isError === true && call.tool !== "Bash" && call.tool !== "PowerShell" && call.tool !== "Monitor";
    const result = typeof call.resultText === "string" ? call.resultText : void 0;
    const resultText = result !== void 0 && result.length > MAX_SCAN ? result.slice(0, MAX_SCAN) : result;
    const outSecrets = resultText ? findSecrets(resultText) : [];
    inputTexts = inputStrings(call.input);
    const inSecrets = inputTexts.flatMap((s) => findSecrets(s));
    let h = d;
    if (failed2) {
      h = { ...d, color: "green", ruleId: denied ? "call.denied" : "call.error", isPrivate: false, isExternal: false, isOutbound: false, noResult: true };
    }
    if (outSecrets.length > 0) {
      const ruleId = d.category === "secret" && !failed2 ? d.ruleId : "secret.material.result";
      h = { ...h, category: "secret", color: "red", ruleId, isPrivate: true };
    }
    secrets = [...outSecrets];
    formatKeys = /* @__PURE__ */ new Set([...outSecrets, ...inSecrets]);
    if (h.category === "secret" && !failed2 && resultText && d.category === "secret") {
      secrets.push(...assignedSecrets(resultText, rules));
      if (d.ruleId.startsWith("secret.command.") && typeof call.input.command === "string") {
        const name2 = /^\s*printenv\s+([A-Za-z_]\w*)\s*$/.exec(call.input.command)?.[1];
        if (name2 && !resultText.trim().includes("\n")) secrets.push(...assignedSecrets(`${name2}=${resultText.trim()}`, rules));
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
      flags: { isPrivate: h.isPrivate, isExternal: h.isExternal, isOutbound: h.isOutbound }
    };
    if (result !== void 0) base.bytes = utf8Bytes(result);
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

// ../kite/hooks/sensitivity.ts
var DEFAULT_ORDER = ["health", "salary", "money", "identity", "legal", "family", "personal"];
var PLAIN_REASONS = /* @__PURE__ */ new Set(["key", "others_words", "about_you", "mail_full"]);
var sorted = /* @__PURE__ */ new WeakMap();
function classesOf(policy) {
  const held = sorted.get(policy);
  if (held !== void 0) return held;
  const names3 = Object.keys(policy.classes).filter((name2) => name2 !== "secret");
  const words2 = [...DEFAULT_ORDER.filter((name2) => names3.includes(name2)), ...names3.filter((name2) => !DEFAULT_ORDER.includes(name2))];
  const cls = (name2) => policy.classes[name2];
  const outsideTalk = (level) => words2.filter((name2) => cls(name2).talkOnly !== true && levelOf(cls(name2)) === level);
  const out = {
    words: words2,
    high: outsideTalk("high"),
    private: outsideTalk("private"),
    talk: words2.filter((name2) => cls(name2).talkOnly === true || name2 === "family" || name2 === "health")
  };
  sorted.set(policy, out);
  return out;
}
function reasonSignals(item, rules = RULES) {
  if (item.reason === "colleague_private") return (item.signals ?? []).filter((group) => classesOf(rules.policy).talk.includes(group));
  return item.reason === void 0 || PLAIN_REASONS.has(item.reason) ? [] : [item.reason];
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
      const tail2 = /[a-z0-9]$/.test(term) ? `(?![${edge}])` : "";
      const needsEdge = /^[a-z0-9]/.test(term);
      const spaces = isLoose ? /(?<![ -])-*[ ][ -]*/g : / +/g;
      const space = isLoose ? "[\\s-]" : "\\s";
      const body = escape(term).replace(spaces, (run2) => space + (run2.length === 1 ? "+" : `{${run2.length},}`));
      ascii.push([needsEdge, body + tail2]);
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
function* regexHits(text2, name2, ascii, limit = Infinity) {
  let count = 0;
  for (const pattern of [name2 === "health" ? DOCTOR : void 0, ascii]) {
    if (!pattern) continue;
    for (const [hit2] of text2.matchAll(pattern)) {
      yield hit2;
      if (++count > limit) break;
    }
  }
}
var QUOTED_CODE = /```[\s\S]*?```|`[^`\n\r\u2028\u2029]*`/g;
var ASCII_RUN = /[!-~]+/g;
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
  const home2 = HOME_FOLDER.exec(core);
  const folders = home2 === null ? core : core.slice(home2[0].length);
  if (!personal && (call || CODE_FOLDER.test(folders) || DATA_FILE.test(path))) return null;
  if (found !== null) return { extension: extension(found), cue: personal || PATH.test(path) || !PROJECT_FILE.test(path) };
  if (personal || PATH.test(core) || WEB_HOST.test(core)) return { extension: [end, end], cue: personal };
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
  const view = maskQuotes(read, code);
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
  if (!COMPOUND_GAP.test(gap)) return false;
  const words2 = gap.match(/[A-Za-z0-9]+/g) ?? [];
  return words2.length <= most && !words2.some((word) => FUNCTION_WORDS.has(word.toLowerCase()));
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
  const word = WORD_BEFORE.exec(head2);
  if (word !== null && REFERENCES.has(word[1].toLowerCase())) return true;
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
  const lines2 = [...view.matchAll(TABLE_LINE)];
  let at = 0;
  while (at < lines2.length) {
    let stop = at + 1;
    while (stop < lines2.length && lines2[stop].index <= lines2[stop - 1].index + lines2[stop - 1][0].length + 2) stop++;
    if (stop - at > 1) {
      const tail2 = lines2[Math.min(stop, at + 21) - 1];
      found.push([[lines2[at].index, lines2[at].index + lines2[at][0].length], [lines2[at + 1].index, tail2.index + tail2[0].length]]);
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
  const handle2 = PAYMENT_HANDLE.exec(view);
  if (handle2 !== null) money.push(handle2[0].slice(0, 4));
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
  let possessiveEnds;
  let software;
  let clauses;
  let sentences;
  let people;
  const personalRange = () => {
    if (personal === void 0) {
      const found = spansOf(nameView(), matcherOf(cues.personal ?? EMPTY, false));
      for (const hit2 of view.matchAll(TIMES)) found.push([hit2.index, hit2.index + hit2[0].length]);
      for (const hit2 of nameView().matchAll(NAME_POSSESSIVE)) found.push([hit2.index, hit2.index + hit2[0].length]);
      personal = found.length === 0 ? null : [found.reduce((low, [, stop]) => Math.min(low, stop), Infinity), found.reduce((high, [begin]) => Math.max(high, begin), -1)];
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
  const peopleOf2 = () => {
    if (people === void 0) {
      const names3 = givenNames();
      const found = [...nameView().matchAll(CAPITALIZED_WORD)].filter((hit2) => names3.has(hit2[0])).map((hit2) => hit2.index);
      for (const pattern of [PERSON_TITLE, CJK_PERSON]) for (const hit2 of nameView().matchAll(pattern)) found.push(hit2.index);
      people = ascending(found);
    }
    return people;
  };
  const softwareEdges = () => {
    if (software === void 0) {
      const starts = documents.map(([start]) => start);
      const inside = ([begin, stop]) => {
        const at = lowerBound(starts, begin + 1) - 1;
        return at >= 0 && documents[at][1] >= stop;
      };
      const words2 = spansOf(view, matcherOf(cues.software ?? EMPTY, false));
      const found = [...documents.length > 0 ? words2.filter((span) => !inside(span)) : words2, ...code];
      found.sort(compareSpans);
      software = [found.map(([begin]) => begin), found.map(([, stop]) => stop)];
    }
    return software;
  };
  return {
    admits(text2, start, end) {
      let before = start;
      while (before > 0 && (SPACE.test(text2[before - 1]) || EMPHASIS.includes(text2[before - 1]))) before--;
      if (anyBetween(possessives(), before, start) || cue) return true;
      const range = personalRange();
      if (range !== null && (range[0] <= start || range[1] >= end)) return true;
      const [begins, stops] = softwareEdges();
      if (begins.length === 0) return true;
      let hasName = false;
      if (peopleOf2().length > 0) {
        const [first2, stop] = around(sentences ??= endsOf(view, SENTENCE_END), start, end, text2.length);
        hasName = anyBetween(peopleOf2(), first2, stop - 1);
      }
      hasName ||= CJK_NAME_BEFORE.test(nameView().slice(Math.max(0, start - 3), start));
      if (hasName) {
        const after = lowerBound(begins, end);
        let compound = after < begins.length && compoundGap(view.slice(end, begins[after]), 2);
        const wordIndex = lowerBound(begins, start);
        for (let at = wordIndex - 1; !compound && at >= Math.max(0, wordIndex - 3); at--) compound = stops[at] <= start && compoundGap(view.slice(stops[at], start), 1);
        if (!compound) return true;
      }
      const [low, high] = around(clauses ??= endsOf(view, CLAUSE_END), start, end, text2.length);
      const first = lowerBound(begins, low);
      const last = lowerBound(begins, high);
      for (let at = first; at < last; at++) {
        if (begins[at] < start || begins[at] >= end || stops[at] > end) return false;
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
  const labels = values?.labels;
  for (const name2 of classesOf(policy).words) {
    const cls = policy.classes[name2];
    if (cls.talkOnly && !talk) continue;
    const raw = withoutExceptions(read, cls.except, false);
    const own = blanked !== read ? withoutExceptions(blanked, cls.except, false) : raw;
    const admits = (start, end) => around2.admits(own, start, end);
    const { alone, cued } = splitOf(cls);
    const seen = /* @__PURE__ */ new Set();
    const labeling = /* @__PURE__ */ new Set();
    let count = 0;
    const builtins = values !== void 0 && NOTE_LABELS[name2] !== void 0 ? NOTE_LABELS[name2] : [];
    const wide = builtins.length > 0 ? valueView(raw) : raw;
    const scans = [
      [name2 === "health" ? NOTE_DOCTOR : void 0, void 0, raw],
      [alone.ascii, void 0, raw],
      [labels ? cued.ascii : void 0, labels, raw],
      ...builtins.map(([pattern, kind]) => [pattern, values.follows(kind), wide]),
      [cued.ascii, admits, own]
    ];
    for (const [pattern, counts, text2] of scans) {
      if (pattern === void 0) continue;
      for (const hit2 of text2.matchAll(pattern)) {
        if (counts === admits && labeling.has(hit2.index)) continue;
        if (counts !== void 0 && !counts(hit2.index, hit2.index + hit2[0].length)) continue;
        if (counts !== void 0 && counts !== admits) labeling.add(hit2.index);
        seen.add(hit2[0].toLowerCase().replace(/\s+/g, " "));
        if (++count > 50) break;
      }
    }
    for (const term of alone.other) if (raw.includes(term)) seen.add(term);
    for (const term of cued.other) {
      if (labels !== void 0 && firstCounting(raw, term, labels) || firstCounting(own, term, admits)) seen.add(term);
    }
    for (const key of values?.families().get(name2) ?? EMPTY) seen.add(key);
    if (seen.size > 0) found.set(name2, seen);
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
  for (const name2 of classesOf(policy).words) {
    const cls = policy.classes[name2];
    if (cls.talkOnly && !talk) continue;
    const clean2 = withoutExceptions(input, cls.except, label);
    const { ascii, other } = matcherOf(cls.words ?? EMPTY, label);
    const seen = /* @__PURE__ */ new Set();
    let count = 0;
    for (const hit2 of regexHits(clean2, name2, ascii, 50)) {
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
    if (oneHit ? count > 0 : seen.size >= 2 || count >= 3) found.set(name2, seen);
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
    if (item.source === "files" && item.origin?.label === "your instructions") return { level: "private" };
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
function higher(a, b) {
  return LEVEL_RANK[b.level] > LEVEL_RANK[a.level] ? b : a;
}
function matchedTerms(text2, groups, rules = RULES, max = 6) {
  const out = [];
  try {
    const label = folded(text2.slice(0, CONTENT_SCAN).replace(/[‘’]/g, "'"), false).replace(/_/g, " ");
    const add = (hit2) => {
      const word = hit2.replace(/\s+/g, " ").trim();
      if (!out.some((held) => held.toLowerCase() === word.toLowerCase())) out.push(word);
    };
    for (const name2 of groups) {
      if (!Object.hasOwn(rules.policy.classes, name2)) continue;
      const cls = rules.policy.classes[name2];
      const clean2 = withoutExceptions(label, cls.except, true);
      const { ascii, other } = matcherOf(cls.words ?? EMPTY, true);
      for (const hit2 of regexHits(clean2, name2, ascii)) {
        if (out.length >= max) return out;
        add(hit2);
      }
      for (const term of other) {
        if (out.length >= max) return out;
        if (clean2.includes(term)) add(term);
      }
    }
  } catch {
  }
  return out;
}

// ../kite/hooks/task-title.ts
var TASK_TITLE_MAX = 80;
var MAX_PROMPT_CHARS = 2e4;
var MAX_LEADING_WRAPPERS = 64;
var MENTION_ROOTS = /^\/(?:Users|home|private|tmp|var|Volumes|opt|mnt|Applications|Library)\/./;
var DRIVE = /^[A-Za-z]:[\\/]/;
var MENTION_TAIL = /[),.;:!?，。；：！？）]+$/;
var EXTENSION = /\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}$/;
function withoutLineRange(path) {
  return path.replace(/#L\d+(?:-L?\d+)?$/, "");
}
function isQuotedFile(text2) {
  return text2.startsWith("/") || text2.startsWith("~/") || text2.startsWith("./") || text2.startsWith("../") || DRIVE.test(text2);
}
function isPlainFile(text2) {
  const path = withoutLineRange(text2);
  if (MENTION_ROOTS.test(path) || DRIVE.test(path)) return true;
  if (path.startsWith("~/") || path.startsWith("./") || path.startsWith("../")) return path.length > 2;
  if (path.startsWith("/")) return false;
  const base = path.slice(path.lastIndexOf("/") + 1);
  return /^[^/@]/.test(path) && EXTENSION.test(base) && base.replace(EXTENSION, "") !== "";
}
function hasWords(text2) {
  return /[\p{L}\p{N}]/u.test(text2);
}
var TAG_LINE = /^\s*<\/?[a-z][a-z0-9_-]{0,40}(?:\s[^<>]*)?\/?>\s*$/i;
function withoutLeadingWrappers(text2) {
  let rest = text2;
  for (let i = 0; i < MAX_LEADING_WRAPPERS; i++) {
    const open3 = /^\s*<([a-z][a-z0-9_-]{0,40})(?:\s[^>\n]{0,400})?>/i.exec(rest);
    if (open3 === null) break;
    const close = new RegExp(`</${open3[1]}(?:\\s[^>]*)?>`, "gi");
    close.lastIndex = open3[0].length;
    const found = close.exec(rest);
    if (found === null) break;
    rest = rest.slice(found.index + found[0].length);
  }
  return rest;
}
function urlsAsHosts(text2) {
  return text2.replace(/\bhttps?:\/\/[^\s<>"'`]+/gi, (url) => {
    const tail2 = /[),.;:!?]+$/.exec(url)?.[0] ?? "";
    const authority = url.slice(url.indexOf("//") + 2, url.length - tail2.length).split(/[/?#]/)[0] ?? "";
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    return host === "" ? tail2 : `${host}${tail2}`;
  });
}
var ABBREVIATION = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|cf|approx|No|Fig)$/;
function firstSentence(line) {
  const ends = /[。；！？]|[.;!?](?=\s)/g;
  for (let m = ends.exec(line); m !== null; m = ends.exec(line)) {
    if (m[0] === "." && ABBREVIATION.test(line.slice(0, m.index))) continue;
    const head2 = line.slice(0, m.index + (/[！？!?]/.test(m[0]) ? 1 : 0));
    return hasWords(head2) ? head2 : line;
  }
  return line;
}
function clipTitle(text2, max) {
  const chars = Array.from(text2.replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}\u2026` : chars.join("");
}
function taskTitleOf(text2) {
  if (typeof text2 !== "string") return void 0;
  const bare = labelMasker([text2])(withoutLeadingWrappers(text2)).slice(0, MAX_PROMPT_CHARS).replace(/<([a-z][a-z0-9_-]{0,40})(\s[^>]*)?>[\s\S]*?<\/\1(?:\s[^>]*)?>/gi, " ").replace(/<[a-z][a-z0-9_-]{0,40}\s*\/>/gi, " ").trim();
  if (bare === "" || bare.startsWith("[Request interrupted") || /^Caveat:/.test(bare)) return void 0;
  const mentions = [];
  const typed = bare.replace(/(?<![A-Za-z0-9_.+\-@/\\])@(?:"([^"\n]{1,1000})"|([^\s"]{1,1000}))/g, (whole, quoted, plain) => {
    if (quoted !== void 0) {
      if (!isQuotedFile(quoted)) return whole;
      mentions.push(quoted);
      return " ";
    }
    const raw = plain ?? "";
    const tail2 = MENTION_TAIL.exec(raw)?.[0] ?? "";
    const path = raw.slice(0, raw.length - tail2.length);
    if (!isPlainFile(path)) return whole;
    mentions.push(path);
    return ` ${tail2}`;
  });
  const line = (typed.split("\n").find((one2) => hasWords(one2) && !TAG_LINE.test(one2)) ?? "").replace(/[ \t]+(?=[),.;:!?，。；：！？）])/g, "").replace(/[(（[]\s*[)）\]]/g, "").replace(/^[\s),.;:，。；：）]+/, "");
  const first = mentions[0];
  const named = line !== "" ? firstSentence(urlsAsHosts(maskSecrets(line.trim()))) : first !== void 0 ? maskSecrets(fileTitleOf(first)) : "";
  const one = clipTitle(named, TASK_TITLE_MAX);
  return one === "" ? void 0 : one;
}
function fileTitleOf(path) {
  const base = withoutLineRange(path.trim()).replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const stem = base.replace(/\.[A-Za-z0-9]{1,8}$/, "");
  return stem === "" ? base : stem;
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
  const one = maskSecrets(text2).replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}\u2026` : one;
}
function baseName2(path) {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
}
function snake2(name2) {
  return name2.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
function words(name2) {
  return snake2(name2).split(/[^a-z0-9]+/).filter(Boolean);
}
function verbOf(name2) {
  for (const w of words(name2)) {
    if (["get", "fetch", "read", "view", "show", "open", "download", "export", "retrieve", "describe"].includes(w)) return "get";
    if (["list", "search", "query", "find", "browse", "lookup", "recent", "history", "scan"].includes(w)) return "list";
  }
  return "other";
}
var IMAGE_EXT = /\.(png|jpe?g|gif|heic|heif|webp|tiff?|bmp|svg|raw|cr2|nef|dng)$/i;
function fileKind(name2, isDir = false) {
  if (isDir) return "folder";
  return IMAGE_EXT.test(name2) ? "image" : "doc";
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
  if (/^\d{4}-\d\d-\d\d$/.test(t)) return civilDate(t).getTime();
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
    const name2 = str2(v[key]);
    if (name2 !== void 0 && name2.length <= 120) return name2;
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
  const name2 = personOf(v);
  if (name2 !== void 0 && !into.includes(name2)) into.push(name2);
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
function toolSource(name2, rules) {
  const map = rules.itemToolSources ?? RULES.itemToolSources;
  return map[name2] ?? map[name2.toLowerCase()];
}
function isScreenServer(server) {
  const s = server.toLowerCase();
  if (s.includes("computer-use") || s.includes("computer_use")) return "desktop";
  if (/browser|chrome|playwright|puppeteer/.test(s)) return "browser";
  return void 0;
}
function isCapture(name2, input, resultText = "") {
  if (/screenshot|(^|_)zoom$/.test(name2)) return true;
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
function sourceFromNames(server, name2, rules) {
  const s = server.toLowerCase();
  const screen = isScreenServer(server);
  if (screen !== void 0) return screen === "desktop" ? "screen" : null;
  const internal = (rules.internalServers ?? []).some((p) => s.startsWith(p.toLowerCase()));
  if (internal) return null;
  const byTool = toolSource(name2, rules);
  if (byTool !== void 0) return byTool;
  const byServer = longestKeyword2(rules.itemSourceKeywords ?? RULES.itemSourceKeywords, s);
  if (byServer !== void 0) return byServer;
  const serverKind = longestKeyword2(rules.connectorKinds, s);
  return serverKind === "code" || serverKind === "web" ? null : void 0;
}
function sourceOfTool(server, name2, rules = RULES, serverTools, kind) {
  const source = sourceFromNames(server, name2, rules);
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
      const name2 = str2(h.name);
      const value = str2(h.value);
      if (name2 !== void 0 && value !== void 0) out[name2.toLowerCase()] = value;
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
function minutesOf(o) {
  const seconds = typeof o.duration_seconds === "number" ? o.duration_seconds : typeof o.duration_ms === "number" ? o.duration_ms / 1e3 : void 0;
  return seconds !== void 0 && Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : void 0;
}
function meetingDrafts(root, name2, input, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const verb = verbOf(name2);
  const isTranscript = /transcript/.test(name2);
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
    let minutes;
    for (const { o } of group.recs) {
      title ??= titleOf(o, ["title", "name", "topic", "meeting_title"]);
      when ??= firstWhen(o);
      minutes ??= minutesOf(o);
      const plist = Array.isArray(o.participants) ? o.participants : Array.isArray(o.participant_details) ? o.participant_details : Array.isArray(o.attendees) ? o.attendees : void 0;
      if (plist !== void 0) {
        participants = Math.max(participants ?? 0, plist.length);
        peopleOf(plist, who);
      }
      if (Array.isArray(o.participant_details)) peopleOf(o.participant_details, who);
      const lines2 = Array.isArray(o.lines) ? o.lines : Array.isArray(o.transcript) ? o.transcript : Array.isArray(o.segments) ? o.segments : void 0;
      if (lines2 !== void 0) {
        hasLines = hasLines || lines2.length > 0;
        for (const line of lines2) {
          if (!isObj(line)) continue;
          const who1 = personOf(line.speaker) ?? personOf(line.speaker_name) ?? personOf(line.participant);
          if (who1 !== void 0) speakers.add(who1);
        }
        if (o.has_more === true) isWhole = false;
        const total = typeof o.total_line_count === "number" ? o.total_line_count : void 0;
        const count = typeof o.line_count === "number" ? o.line_count : lines2.length;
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
    else if (hasContent) depth = verb === "get" && /note|meeting/.test(name2) && isWhole ? "full" : "excerpt";
    else depth = "subject";
    if (/download_audio|audio/.test(name2)) depth = "full";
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
    if (minutes !== void 0) d.minutes = minutes;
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
function eventDrafts(root, name2, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const verb = verbOf(name2);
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
function chatDrafts(root, name2, input, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const isThread = /thread|replies/.test(name2);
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
function docDrafts(root, name2, input, rules, resultText) {
  const verb = verbOf(name2);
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
function heldNoteTitle(note) {
  const classes2 = stringsOf(note.classes).slice(0, 8);
  const label = classes2.length > 1 ? `${classes2.slice(0, -1).join(", ")} and ${classes2.at(-1)}` : classes2[0];
  const title = [label, str2(note.kind) ?? "note"].filter(Boolean).join(" ");
  return title.charAt(0).toUpperCase() + title.slice(1);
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
function sharedDrafts(text2, connector, rules) {
  const drafts = [];
  for (const { note, pointer } of sharedRows(sharedResult(text2))) {
    const body = str2(note.text);
    const d = body === void 0 ? draft("shared", { title: heldNoteTitle(note), titleFrom: "none", depth: "subject", pointer, connector }) : draft("shared", { title: excerptTitle(body), titleFrom: "excerpt", depth: "full", pointer, connector });
    if (body !== void 0) {
      const signals = contentSignals([body, str2(note.source), ...stringsOf(note.topics)].join("\n"), rules);
      if (signals.length) d.signals = signals;
    }
    const id = str2(note.id);
    if (id !== void 0) d.ref = id;
    const when = whenOf(note.at);
    if (when !== void 0) d.when = when;
    const by = str2(note.by);
    if (id?.includes(".~")) d.origin = { label: "attached memory" };
    else if (by === "claude-code" || by === "codex") d.origin = { label: by === "codex" ? "by Codex" : "by Claude Code" };
    drafts.push(d);
  }
  return drafts;
}
function genericDrafts(root, name2, source, rules) {
  const { recs, isEmpty } = recordsOf(root);
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty };
  const verb = verbOf(name2);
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
function screenDraft(server, name2, input, resultText) {
  if (isScreenServer(server) !== "desktop") return void 0;
  if (name2 === "read_clipboard") return draft("screen", { title: "Clipboard", depth: "full", ref: "screen:clipboard", connector: server });
  if (!isCapture(name2, input, resultText)) return void 0;
  const app = str2(input.app) ?? str2(input.app_name) ?? str2(input.application) ?? str2(input.bundle_id);
  const title = app !== void 0 ? oneLine(app, 60) : "Screen";
  return draft("screen", { title, depth: "full", ref: `screen:desktop:${title}`, connector: server });
}
function mcpDrafts(call, judgement, ctx, rules) {
  const split2 = call.tool === "ReadMcpResourceTool" || call.tool === "ReadMcpResourceDirTool" ? { server: str2(call.input.server) ?? "mcp", name: "read_resource" } : splitMcp(call.tool);
  if (split2 === void 0) return [];
  const { server, name: name2 } = split2;
  const input = call.input;
  const screen = call.isError === true ? void 0 : screenDraft(server, name2, input, call.resultText ?? "");
  if (screen !== void 0) return [{ ...screen, origin: { label: detailSource(screen) } }];
  if (judgement.flags.isOutbound || judgement.action === "write" || judgement.action === "send" || judgement.action === "agent") return [];
  if ((rules.itemSkipTools ?? RULES.itemSkipTools).includes(name2)) return [];
  const text2 = call.resultText ?? "";
  if (sharedMemoryOp(call.tool) === "read") return sharedDrafts(text2, server, rules);
  const root = parseLoose(text2);
  const serverTools = typeof ctx.serverTools === "function" ? ctx.serverTools(server) : void 0;
  const source = sourceOfTool(server, name2, rules, serverTools, kindFromRule(judgement.ruleId)) ?? (judgement.category === "web" || judgement.category === "external_text" ? void 0 : sourceOfShape(root));
  if (source === void 0 || source === "screen") return [];
  let adapted;
  switch (source) {
    case "meetings":
      adapted = meetingDrafts(root, name2, input, rules);
      break;
    case "calendar":
      adapted = eventDrafts(root, name2, rules);
      break;
    case "mail":
      adapted = mailDrafts(root, rules);
      break;
    case "chat":
      adapted = chatDrafts(root, name2, input, rules);
      break;
    case "docs":
      adapted = docDrafts(root, name2, input, rules, text2);
      break;
    case "contacts":
      adapted = contactDrafts(root);
      break;
    default:
      adapted = genericDrafts(root, name2, source, rules);
  }
  const origin = { label: connectorOrigin(server, name2, serverTools) };
  if (adapted.isRecognized) return adapted.drafts.map((d) => ({ ...d, connector: server, origin }));
  if (text2.trim() === "" || root !== void 0 && isEmptyResult(root)) return [];
  return [{ ...unknownDraft(source, server), origin }];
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
function isAgentMemory(abs, home2, rules = RULES) {
  return (rules.agentMemoryPaths ?? RULES.agentMemoryPaths).some((glob) => matchGlob(glob, abs, home2));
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
function isAgentMemoryDir(abs, home2, rules) {
  return isAgentMemory(`${abs.replace(/\/+$/, "")}/MEMORY.md`, home2, rules);
}
function personalRoots(home2, rules) {
  return (rules.personalFileDirs ?? RULES.personalFileDirs).map((dir) => `${home2}/${dir.replace(/^\/+|\/+$/g, "")}`);
}
function workspaceOf(ctx, rules = RULES) {
  const home2 = ctx.home.replace(/\/+$/, "");
  const repo = ("outerRepo" in ctx ? ctx.outerRepo : void 0) ?? ctx.cwdRepo ?? ctx.cwd;
  if (typeof repo !== "string" || !repo.startsWith("/")) return void 0;
  const parent = repo.replace(/\/+$/, "").slice(0, repo.replace(/\/+$/, "").lastIndexOf("/")) || "/";
  if (parent === "/" || parent === home2 || home2.startsWith(`${parent}/`)) return void 0;
  if (personalRoots(home2, rules).some((root) => root === parent || root.startsWith(`${parent}/`))) return void 0;
  return isUnder(parent, home2) ? parent : void 0;
}
var BUILD_FILES = /* @__PURE__ */ new Set(["makefile", "gnumakefile", "dockerfile"]);
function isToolingFile(abs, isDir, rules) {
  const dirs = rules.itemToolDirs ?? RULES.itemToolDirs;
  const segments = abs.split("/");
  if (segments.slice(0, -1).some((seg) => dirs.includes(seg))) return true;
  if (isDir) return dirs.includes(segments.at(-1) ?? "");
  const name2 = (segments.at(-1) ?? "").toLowerCase();
  const exts = rules.itemCodeExtensions ?? RULES.itemCodeExtensions;
  const bare = name2.replace(/^\./, "");
  if ((name2.startsWith(".") || BUILD_FILES.has(name2)) && exts.includes(bare)) return true;
  const dot = name2.indexOf(".", 1);
  if (dot < 0) return false;
  const long = name2.slice(dot + 1);
  return exts.includes(long) || exts.includes(name2.slice(name2.lastIndexOf(".") + 1));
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
  const home2 = ctx.home.replace(/\/+$/, "");
  if (home2 === "" || home2 === "/") return void 0;
  if (hit2.category === "outside" && !personalRoots(home2, rules).some((root) => isUnder(abs, root))) return void 0;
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
function rootOfHeader(header, roots, cwd, home2) {
  const abs = resolvePath(header, cwd, home2).replace(/\/+$/, "");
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
  const name2 = line.trim();
  if (name2 === "" || name2 === "." || name2 === ".." || name2.length > 400) return void 0;
  if (name2.endsWith("/")) isDir = true;
  const clean2 = name2.replace(/\/+$/, "");
  const isWhole = clean2.startsWith("/") || clean2.startsWith("~");
  if (!isWhole && clean2.includes(": /")) return void 0;
  return { clean: clean2, isDir, isWhole };
}
function placeUnder(clean2, dir, home2) {
  const at = dir.replace(/\/+$/, "");
  if (!clean2.includes("/")) return `${at}/${clean2}`;
  const segs = at.split("/");
  const parts = clean2.split("/");
  for (let k = Math.min(segs.length - 1, parts.length); k >= 1; k--) {
    if (segs.slice(-k).join("/") === parts.slice(0, k).join("/")) return [...segs, ...parts.slice(k)].join("/");
  }
  return resolvePath(clean2, at, home2);
}
function nameLines(text2, base, cwd, home2, max, options) {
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
      dir = roots !== void 0 ? rootOfHeader(line.header, roots, cwd, home2) : resolvePath(line.header, cwd, home2);
      if (all !== void 0) headerDir = rootOfHeader(line.header, all, cwd, home2) ?? resolvePath(line.header, cwd, home2);
      continue;
    }
    const { clean: clean2, isDir, isWhole } = line;
    const whole = isWhole ? resolvePath(clean2, cwd, home2) : void 0;
    const at = whole ?? (dir !== void 0 ? placeUnder(clean2, dir, home2) : void 0);
    let places = [];
    if (all !== void 0) {
      const under = (folder) => [placeUnder(clean2, folder, home2), ...baseName2(folder) === clean2 ? [folder.replace(/\/+$/, "")] : []];
      const candidates = whole !== void 0 ? [whole] : headerDir !== void 0 ? under(headerDir) : all.flatMap(under);
      places = [...new Set(candidates)].filter((p) => all.some((folder) => isUnder(p, folder.replace(/\/+$/, "") || "/")));
    }
    if (at === void 0 && places.length === 0) continue;
    out.push({ name: baseName2(clean2), isDir, ...at !== void 0 ? { at } : {}, places });
  }
  return out;
}
function listedNames(text2, base, cwd, home2, max = 5e3, options = {}) {
  return nameLines(text2, base, cwd, home2, max, { ...options.roots !== void 0 ? { roots: options.roots } : {} }).flatMap((line) => line.at === void 0 ? [] : [{ name: line.name, abs: line.at, isDir: line.isDir }]);
}
function placeOf(places, listed) {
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
    const found = listed === void 0 ? void 0 : placeOf(line.places, listed);
    if (found === void 0) {
      if (listing.isPlain && line.at !== void 0) out.push({ name: line.name, abs: line.at, isDir: line.isDir });
    } else if (found !== null) out.push({ name: line.name, abs: found, isDir: line.isDir });
  }
  return out;
}
function nameDrafts(names3, ctx, rules, connector) {
  const out = [];
  const home2 = ctx.home.replace(/\/+$/, "");
  const seen = /* @__PURE__ */ new Set([home2, ...personalRoots(home2, rules)]);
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
  const home2 = ctx.home.replace(/\/+$/, "");
  const homeRoots = /* @__PURE__ */ new Set([home2, ...personalRoots(home2, rules)]);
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
    const lines2 = text2.split("\n").map((line) => line.replace(/:\d+$/, ""));
    return nameDrafts(listedNames(lines2.join("\n"), base, ctx.cwd, ctx.home), ctx, rules, "Grep");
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
  const lines2 = (call.resultText ?? "").split("\n").map((line) => line.replace(/^\s*-\s+/, ""));
  return nameDrafts(listedNames(lines2.join("\n"), base, ctx.cwd, ctx.home), ctx, rules, "LS");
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
  const add = (name2) => {
    if (name2.length > 80 || findSecrets(name2).length > 0 || out.includes(name2)) return;
    out.push(name2);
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
      const name2 = m[1];
      const value = line.slice(line.search(/[=:]/) + 1);
      if (isSecretName(snake2(name2), rules) || findSecrets(value).length > 0) add(name2);
      continue;
    }
    JSON_ASSIGN.lastIndex = 0;
    let j;
    while ((j = JSON_ASSIGN.exec(line)) !== null) {
      const name2 = j[1];
      if (isSecretName(snake2(name2), rules)) add(name2);
    }
  }
  return out;
}
function keyFileClass(path, home2, rules) {
  const rule2 = secretFileRule(path, home2, rules);
  if (rule2?.id === "secret.file.dotenv") return "env file";
  if (rule2 || /(?:^|\/)(?:config|settings|credentials)(?:\.(?:json|ini|toml|ya?ml|cfg|conf))?$/i.test(path)) return "config";
  return "command output";
}
function keyDraft(title, ref, connector, fileClass, hasNoKeyValue = false) {
  const d = draft("keys", { kind: "key", title, depth: "full", ref, connector, origin: { label: fileClass } });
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
  const add = (name2) => {
    if (name2 !== void 0 && !out.includes(name2)) out.push(name2);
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
  const words2 = filter.trim().split(/\s+/).map((word) => word.replace(/^(['"])(.*)\1$/, "$2"));
  for (let i = 0; i < words2.length; i++) {
    const word = words2[i];
    if (word === "-e" || word === "--regexp") return VARIABLE.test(words2[i + 1] ?? "") ? words2[i + 1] : void 0;
    if (word.startsWith("-")) continue;
    return VARIABLE.test(word) ? word : void 0;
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
    const shown3 = baseName2(file);
    let fileClass2 = judgement.ruleId === "secret.file.dotenv" ? "env file" : "config";
    if (files.length > 1 && files.some((path) => keyFileClass(path, ctx.home, rules) !== fileClass2)) fileClass2 = "command output";
    const hasNoKeyValue = !keyMaterialIn(call.resultText, judgement.ruleId, rules);
    if (names3.length === 0) out.push(keyDraft(shown3, file, shown3, fileClass2, hasNoKeyValue));
    else for (const name2 of names3) out.push(keyDraft(name2, `${file}#${name2}`, shown3, fileClass2, hasNoKeyValue));
    return out;
  }
  if (judgement.ruleId.startsWith("secret.command.")) {
    const names3 = keyNamesIn(text2, rules);
    const command = str2(call.input.command) ?? "";
    for (const asked of askedKeyNames(command, rules).reverse()) if (!names3.includes(asked)) names3.unshift(asked);
    const sought = names3.length === 0 ? soughtKeyName(command) : void 0;
    if (sought !== void 0) names3.push(sought);
    if (names3.length === 0) out.push(keyDraft(KEY_LABEL[secretKinds(text2)[0] ?? ""] ?? COMMAND_KEY_LABEL[judgement.ruleId] ?? "Key", `command:${where}`, call.tool, "command output"));
    else for (const name2 of names3) out.push(keyDraft(name2, `env#${name2}`, call.tool, "command output"));
    return out;
  }
  const found = secretKinds(text2);
  const readPaths = call.tool === "Read" || SHELLS.has(call.tool) ? files : [];
  const isWebText = judgement.action === "web" || readPaths.some((p) => (rules.agentWorkPaths ?? RULES.agentWorkPaths).some((glob) => matchGlob(glob, p, ctx.home)));
  const kinds = isWebText ? found.filter((kind) => !PUBLIC_KEY_KINDS.has(kind)) : found;
  if (found.length > 0 && kinds.length === 0) return out;
  const fileClass = files.length === 1 ? keyFileClass(files[0], ctx.home, rules) : "command output";
  for (const kind of kinds.length > 0 ? kinds : ["key"]) out.push(keyDraft(KEY_LABEL[kind] ?? "Key", `${where}#${kind}`, where, fileClass));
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
function whereOf(d, home2, rules) {
  if (home2 === void 0 || d.source !== "files" && d.source !== "docs" && d.source !== "photos" || d.ref === void 0 || !isAbsolutePath(d.ref)) return void 0;
  const root = personalRoots(home2.replace(/\/+$/, ""), rules).find((r) => isUnder(d.ref, r));
  if (root === void 0) return void 0;
  const inner = d.ref.slice(root.length).split("/").filter((part) => part !== "");
  const folders = inner.slice(0, -1);
  return folders.length === 0 ? void 0 : folders.join(" ");
}
function judged(d, rules, maskLabel, home2) {
  const out = { ...d, title: oneLine(maskLabel(d.title), 160) };
  if (d.who !== void 0) {
    const who = d.who.map((w) => oneLine(maskLabel(w), 80)).filter((w) => w !== "").slice(0, 8);
    if (who.length > 0) out.who = who;
    else delete out.who;
  }
  if (out.title === "" && out.titleFrom !== "none") out.titleFrom = "none";
  const where = whereOf(out, home2, rules);
  const j = judgeItem(where === void 0 ? out : { ...out, where }, rules);
  return j.reason === void 0 ? { d: out, level: j.level } : { d: out, level: j.level, reason: j.reason };
}
function finalize(drafts, call, rules, home2, evidence) {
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
  return capped(drafts.map((d) => judged(d, rules, maskLabel, home2)), rules).map((j, i) => {
    const item = materialize(j, `${toolUseId}:${i}`);
    if (j.members) item.members = j.members.map((member, index) => materialize(member, `${item.id}:m${index}`));
    if (evidence) {
      for (const one of item.members ?? [item]) {
        let own;
        if (one.source !== "keys" && one.depth !== "name") {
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
      if (!d.origin && d.ref && isAbsolutePath(d.ref)) d.origin = fileOrigin(d, ctx.home, isInstructionFile(d.ref, ctx, rules), rules);
    }
    return drafts.length === 0 ? [] : finalize(drafts, call, rules, ctx.home, evidence);
  } catch {
    return [];
  }
}
function sourceOfCall(call, judgement, ctx, rules = RULES) {
  try {
    const split2 = splitMcp(call.tool);
    if (split2 === void 0) return void 0;
    if (judgement.flags.isOutbound) return void 0;
    const shared = sharedMemoryOp(call.tool);
    if (shared !== void 0) return shared === "read" ? "shared" : void 0;
    const serverTools = "serverTools" in ctx && typeof ctx.serverTools === "function" ? ctx.serverTools(split2.server) : void 0;
    return sourceOfTool(split2.server, split2.name, rules, serverTools, kindFromRule(judgement.ruleId));
  } catch {
    return void 0;
  }
}
var NO_KEY_VALUE = "No key value came back";
var DETAIL_FIELDS = 8;
var DETAIL_VALUE = 400;
var DETAIL_LINES = 40;
var CODE_NAMES = /(^|[_-])(pin|pin[_-]?code|passcode|pass[_-]?code|access[_-]?code|security[_-]?code|otp|cvv|cvc|meeting[_-]?password)($|[_-])/;
function isSecretField(name2, rules = RULES) {
  const s = snake2(name2.trim());
  if (s === "") return false;
  if (CODE_NAMES.test(s)) return true;
  const lead = /^key[_-](.+)$/.exec(s);
  if (lead !== null) return isSecretName(lead[1], rules) || CODE_NAMES.test(lead[1]);
  return isSecretName(s, rules);
}
function clipLines(text2) {
  const lines2 = text2.split("\n");
  const kept = lines2.slice(0, DETAIL_LINES).map((line) => line.length > DETAIL_VALUE ? `${line.slice(0, DETAIL_VALUE)}\u2026` : line);
  if (lines2.length > DETAIL_LINES) kept.push(`\u2026 ${lines2.length - DETAIL_LINES} more lines`);
  return kept.join("\n");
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
    const lines2 = text2.split("\n");
    if (lines2.some((line) => SECTION_HEAD.test(line))) {
      let isOwn = false;
      const own = [];
      for (const line of lines2) {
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
      for (const line of lines2) {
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
function fileOrigin(item, home2, instructions = false, rules = RULES) {
  if (instructions) return { label: "your instructions" };
  const path = item.ref && isAbsolutePath(item.ref) ? displayPath(item.ref, (home2 ?? "").replace(/\/+$/, "")) : "";
  const relative2 = path.startsWith("~/") ? path.slice(2).split("/") : [];
  if (item.source === "memory") {
    const agents = { ".claude": "by Claude", ".codex": "by Codex", ".gemini": "by Gemini" };
    return { label: agents[relative2[0] ?? ""] ?? "agent memory" };
  }
  const folder = maskSecrets(relative2.slice(0, -1).slice(0, 2).join("/"), rules).replace(/\s+/g, " ").trim();
  return folder ? { label: "yours", folder } : { label: "yours" };
}
var WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function civilDate(stamp) {
  const [year, month, day] = stamp.split("-").map(Number);
  return new Date(year, month - 1, day);
}
function localDay(d) {
  return WEEKDAYS[d.getDay()] + " " + MONTHS[d.getMonth()] + " " + d.getDate();
}
function localDateTime(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  return localDay(d) + ", " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}
function formatDates(text2) {
  return text2.replace(/\b\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?\b/gi, (stamp) => {
    if (stamp.length === 10) {
      return localDay(civilDate(stamp));
    }
    return localDateTime(Date.parse(stamp)) || stamp;
  });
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
var BRANDS = {
  gmail: "Gmail",
  slack: "Slack",
  notion: "Notion",
  memoket: "Memoket",
  plaud: "Plaud",
  granola: "Granola",
  "google calendar": "Google Calendar",
  gcal: "Google Calendar",
  "google drive": "Google Drive",
  gdrive: "Google Drive",
  "google contacts": "Google Contacts",
  "google docs": "Google Docs",
  outlook: "Outlook",
  dropbox: "Dropbox",
  discord: "Discord",
  teams: "Teams",
  onedrive: "OneDrive",
  sharepoint: "SharePoint",
  imessage: "iMessage",
  fastmail: "Fastmail",
  protonmail: "Proton Mail",
  zoom: "Zoom",
  otter: "Otter",
  fireflies: "Fireflies",
  fathom: "Fathom",
  tldv: "tl;dv",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  wechat: "WeChat",
  weixin: "WeChat",
  signal: "Signal",
  lark: "Lark",
  feishu: "Feishu",
  dingtalk: "DingTalk",
  box: "Box",
  obsidian: "Obsidian",
  evernote: "Evernote",
  onenote: "OneNote",
  bear: "Bear",
  "apple notes": "Apple Notes",
  logseq: "Logseq",
  roam: "Roam",
  "computer use": "Computer Use"
};
function knownBrand(name2) {
  const words2 = " " + name2.toLowerCase().replace(/^claude_ai_|^plugin_[^_]+_/, "").replace(/[_-]+/g, " ") + " ";
  const match = Object.keys(BRANDS).find((brand) => words2.includes(" " + brand + " "));
  return match ? BRANDS[match] : void 0;
}
function connectorOrigin(server, name2, catalog = []) {
  const toolBrand = (operation) => RULES.itemToolSources[operation] ? knownBrand(operation) : void 0;
  const direct = knownBrand(server) ?? toolBrand(name2);
  if (direct) return direct;
  const brands = new Set(catalog.map(toolBrand).filter((app) => !!app));
  if (["get_transcripts_by_participant", "get_summaries", "search_recordings"].every((op) => catalog.includes(op))) brands.add("Memoket");
  return brands.size === 1 ? [...brands][0] : "Connector";
}
function detailSource(item) {
  return item.origin?.label ?? knownBrand(item.connector ?? "") ?? (item.source === "other" ? "Connector" : SOURCE_NAMES[item.source]);
}
function provenanceWords(item) {
  return [item.loadedAtStart ? "loaded at start" : "", item.importedFrom !== void 0 ? `from ${item.importedFrom}` : ""].filter(Boolean);
}
function detailLocation(item, home2) {
  const loaded = item.loadedAtStart || item.connector === "Context";
  const how = provenanceWords({ loadedAtStart: loaded, importedFrom: item.importedFrom });
  if (item.kind === "key") return [item.origin?.label, ...how].filter(Boolean).join(", ") || void 0;
  if (loaded || item.ref && isAbsolutePath(item.ref) && item.pointer === void 0 && !item.tool?.startsWith("mcp__")) {
    const origin = item.origin ?? fileOrigin(item, home2);
    return [origin.label, origin.folder, ...how].filter(Boolean).join(", ");
  }
  if (!item.origin && !item.connector) return how.length > 0 ? how.join(", ") : void 0;
  const time = item.when ?? item.at;
  return [detailSource(item) + (time ? ", " + localDateTime(time) : ""), ...how].join(", ");
}
function clipped(text2) {
  return text2.length > DETAIL_VALUE ? text2.slice(0, DETAIL_VALUE) + "\u2026" : text2;
}
function shownValue(key, v) {
  const k = snake2(key);
  const value = String(v);
  if (typeof v === "boolean") return value;
  const n = Number(v);
  if (Number.isFinite(n)) {
    if (/^duration_(ms|milliseconds?|sec|seconds?|minutes?|min)$/.test(k)) {
      const seconds = n * (/_(ms|milliseconds?)$/.test(k) ? 1e-3 : /_min/.test(k) ? 60 : 1);
      return seconds < 60 ? Math.round(seconds) + " sec" : Math.round(seconds / 60) + " min";
    }
    if (/^(ts|timestamp|internal_date|start_time|end_time|created_at|updated_at)$/.test(k)) {
      const ms = whenOf(n);
      if (ms !== void 0) return localDateTime(ms);
    }
    const count = /^(?:total_)?(line|message|participant|attendee|word|page|token|byte|file|record|item)_count$/.exec(k);
    if (count) return n + " " + count[1] + (n === 1 ? "" : "s");
    if (/^(count|total_count|total)$/.test(k)) return n + (n === 1 ? " item" : " items");
  }
  return formatDates(value);
}
var OMIT_FIELD = /^(?:id|ids|uuid|uid|etag|e_tag|kind|icon_link|thumbnail_link|resource_name|has_more|next_page_token|next_cursor|is_truncated|content_truncated|total_line_count|line_count)$|_(?:ids?|uuid|uid)$/;
function flatten(v, path, add, depth, rules, secret = false) {
  if (v === void 0 || v === null || v === "") return;
  if (secret && typeof v !== "boolean") return add(path, MASK);
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
    return add(path, shownValue(path.split(".").at(-1) ?? path, v));
  }
  if (Array.isArray(v)) {
    if (!v.length) return;
    if (v.every((x) => typeof x === "string" || typeof x === "number")) {
      add(path, v.slice(0, 20).map((x) => shownValue(path, x)).join(", "));
    } else if (/(?:^|\.)(lines|transcript|segments|utterances)$/.test(path)) {
      const said = v.filter(isObj).slice(0, DETAIL_LINES).map((line) => {
        const speaker = personOf(line.speaker) ?? personOf(line.speaker_name) ?? personOf(line.participant);
        const body = str2(line.text) ?? str2(line.content) ?? str2(line.body);
        return body ? (speaker ? maskSecrets(speaker, rules) + ": " : "") + clipped(formatDates(maskSecrets(body, rules))) : "";
      }).filter(Boolean);
      if (said.length) add(path, said.join("\n"));
    } else if (depth < 4) {
      v.forEach((one, i) => flatten(one, path + "[" + i + "]", add, depth + 1, rules));
    }
    return;
  }
  if (!isObj(v) || depth >= 5) return;
  const header = str2(v.name) ?? str2(v.key);
  for (const [name2, value] of Object.entries(v)) {
    if (OMIT_FIELD.test(snake2(name2)) || /(?:ID|UID)s?$/.test(name2)) continue;
    const joined = path ? path + "." + name2 : name2;
    const sensitive = isSecretField(name2, rules) || name2 === "value" && !!header && isSecretField(header, rules);
    flatten(value, joined, add, depth + 1, rules, sensitive);
  }
}
var MESSAGE_BODY = ["body", "text", "message", "content", "plain", "textBody", "bodyText", "plaintextBody", "markdown", "html"];
function messageText(message) {
  return textOf(message, MESSAGE_BODY).trim() || (isObj(message.payload) ? partsText(message.payload).trim() : "") || textOf(message, ["snippet", "preview", "bodyPreview"]).trim();
}
function messageSender(m) {
  return personOf(m.from) ?? personOf(m.author) ?? personOf(m.sender) ?? personOf(m.user_name) ?? personOf(m.username) ?? personOf(m.user_profile) ?? personOf(m.user) ?? personOf(headersOf(m).from);
}
function messageTotal(o) {
  if (!isObj(o)) return 0;
  const n = Number(o.total_message_count ?? o.totalMessageCount ?? o.total_messages ?? o.message_count ?? o.messageCount);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
function connectorDetail(item, root, rules, detail) {
  const records = [item.pointer, ...item.otherPointers ?? []].map((p) => atPointer(root, p)).filter(isObj);
  if (!records.length) return detail;
  if (item.kind === "event" && records[0]) {
    const start = records[0].start;
    const day = typeof start === "string" ? start : isObj(start) ? str2(start.date) : void 0;
    if (day && /^\d{4}-\d\d-\d\d$/.test(day)) detail.location = detailSource(item) + ", " + formatDates(day);
  }
  const groups = item.level === "high" ? reasonSignals(item, rules) : [];
  let evidence = "";
  const canMatch = () => groups.length > 0 && evidence.length < CONTENT_SCAN;
  const observe = (masked) => {
    if (canMatch()) evidence += (masked + "\n").slice(0, CONTENT_SCAN - evidence.length);
  };
  let fieldCount = 0;
  const finish = () => {
    if (fieldCount > DETAIL_FIELDS) detail.moreFields = fieldCount - DETAIL_FIELDS;
    if (evidence) detail.matched = matchedTerms(evidence, groups, rules);
    return detail;
  };
  const title = formatDates(item.title.trim());
  const add = (name2, value) => {
    if (!value.trim() || value.trim() === title) return;
    fieldCount++;
    if (fieldCount > DETAIL_FIELDS && !canMatch()) return;
    const masked = maskSecrets(value, rules);
    observe(masked);
    if (fieldCount <= DETAIL_FIELDS) {
      const formatted = /(?:^|\.)(lines|transcript|segments|utterances)$/.test(name2) ? masked : clipped(masked);
      detail.fields.push({ name: /^duration_/.test(snake2(name2)) ? "duration" : name2 || "value", value: formatted });
    }
  };
  if (item.kind === "mail" || item.kind === "chat") {
    const messages = records.flatMap((o) => Array.isArray(o.messages) ? o.messages.filter(isObj) : [o]);
    let total = records.reduce((count, record2) => Math.max(count, messageTotal(record2)), messages.length);
    const top = unwrap(root).value;
    if (isObj(top) && Array.isArray(top.messages) && top.messages.length === records.length && top.messages.every((m, i) => m === records[i])) {
      total = Math.max(total, messageTotal(top));
    }
    const hasEnvelope = records.some((o) => Array.isArray(o.messages));
    if (item.kind === "chat" || hasEnvelope || messages.length > 1 || messages[0] && messageText(messages[0])) {
      let shown3 = 0;
      for (const msg of messages) {
        if (shown3 === DETAIL_FIELDS && !canMatch()) break;
        const sender = messageSender(msg);
        const subject = str2(msg.subject) ?? headersOf(msg).subject;
        const body = messageText(msg) || (subject !== item.title ? subject : "");
        if (!body && !sender) continue;
        const name2 = sender ? formatDates(maskSecrets(sender, rules)) : "message";
        const masked = body ? maskSecrets(body, rules) : "";
        observe(name2 + "\n" + masked);
        if (shown3 === DETAIL_FIELDS) continue;
        const value = masked ? clipped(formatDates(masked)) : name2;
        detail.fields.push({ name: body ? name2 : "from", value });
        shown3++;
      }
      if (shown3) {
        fieldCount = shown3;
        if (records.length === 1) {
          const used = /* @__PURE__ */ new Set([
            "messages",
            "from",
            "author",
            "sender",
            "user",
            "user_name",
            "username",
            "user_profile",
            "subject",
            "snippet",
            "preview",
            "bodyPreview",
            "payload",
            "message_count",
            "messageCount",
            "total_messages",
            "total_message_count",
            "totalMessageCount",
            ...MESSAGE_BODY
          ]);
          for (const [key, value] of Object.entries(records[0])) {
            if (!used.has(key) && !OMIT_FIELD.test(snake2(key)) && !/(?:ID|UID)s?$/.test(key)) {
              flatten(value, key, add, 1, rules, isSecretField(key, rules));
            }
          }
        }
        if (shown3 < total) detail.messageCount = shown3 + " of " + total + " messages";
        detail.caption = item.depth === "subject" ? "Subject and sender" : item.depth === "full" && shown3 === total ? "Whole thread" : "First lines";
        return finish();
      }
    }
  }
  for (const record2 of records) flatten(record2, "", add, 0, rules);
  if (fieldCount === 0) return detail;
  if (item.kind === "event") detail.caption = item.depth === "full" ? "Whole event" : "Title and time";
  else if (item.kind === "recording" && item.depth === "subject") detail.caption = "Title and time";
  else if (item.kind === "recording" && records.some((o) => WHOLE_KEYS.some((key) => !!o[key]))) detail.caption = "Transcript";
  else if (item.kind === "mail" && item.depth === "subject") detail.caption = "Subject and sender";
  else if (isHeldNote(item)) {
    const rule2 = str2(records[0]?.rule);
    detail.caption = rule2 && RULE_ID.test(rule2) ? `Text held back by rule ${rule2}` : "Text held back";
  } else if (item.source === "shared") detail.caption = "Whole note";
  else detail.caption = item.kind === "doc" && item.depth === "full" ? "Whole file" : "First lines";
  return finish();
}
function noteBody(text2, detail, rules) {
  const normalized = text2.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!/^---[ \t]*\n/.test(normalized)) return text2;
  const end = /^---[ \t]*(?:\n|$)/gm;
  end.lastIndex = normalized.indexOf("\n") + 1;
  const close = end.exec(normalized);
  const header = normalized.slice(0, close?.index ?? normalized.length);
  const description = /^description:[ \t]*(.*)$/m.exec(header)?.[1]?.trim();
  if (description) {
    const body = /^[>|][-+]?$/.test(description) ? /^description:[^\n]*\n((?:[ \t]+[^\n]*\n?)+)/m.exec(header)?.[1]?.trim().replace(/\s+/g, " ") : description.replace(/^(['"])(.*)\1$/, "$2");
    if (body) detail.location = [detail.location, clipped(formatDates(maskSecrets(body, rules)))].filter(Boolean).join(", ");
  }
  return close ? normalized.slice(end.lastIndex).replace(/^\n+/, "") : "";
}
function itemDetail(item, resultText, rules = RULES, home2, onDisk = false) {
  const detail = { fields: [] };
  if (item.isStack) return detail;
  const location = detailLocation(item, home2);
  if (location) detail.location = location;
  if (item.kind === "key" || item.source === "keys") return { ...detail, caption: item.hasNoKeyValue === true ? NO_KEY_VALUE : "Value hidden" };
  if (item.depth === "name") return { ...detail, caption: "Name only", text: "Only its name" };
  if (!resultText?.trim()) return detail;
  if (item.pointer !== void 0) return connectorDetail(item, item.source === "shared" ? sharedResult(resultText) : parseLoose(resultText), rules, detail);
  if (resultText.trim() === "[image]" || resultText.includes("\0")) return detail;
  const own = onDisk ? resultText : ownPart(item, resultText);
  if (!own?.trim()) return detail;
  let text2 = onDisk ? own : stripReadNumbers(own);
  if (item.kind === "note") text2 = noteBody(text2, detail, rules);
  if (text2.trim()) {
    detail.caption = onDisk ? "as on disk now" : item.depth === "full" ? "Whole file" : "First lines";
    detail.text = clipLines(formatDates(maskSecrets(text2, rules)));
  }
  return detail;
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
function carries(item, hashes, keyPrints, payload) {
  if (payload.files !== void 0 && item.ref !== void 0 && payload.files.has(fileOfRef(item))) return true;
  const title = carryTitle(item);
  if (title && payload.parts.some((part) => hasTitle(part, title))) return true;
  return carriesPrints(item.source === "keys" || item.kind === "key", item.depth === "name", hashes, keyPrints, payload);
}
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
function placeOf2(payload) {
  return payload.host ?? payload.name;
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
      const tail2 = url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, "");
      const query = tail2.search(/[?#]/);
      parts.push(query < 0 ? tail2 : tail2.slice(0, query) + tail2.slice(query).replace(/[a-z][a-z\d+.-]*:\/\/[^/?&#]*/gi, GAP).replace(LOCAL_PATH, GAP));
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
var opts = (names3) => Object.fromEntries(names3.split(" ").map((name2) => [name2, 1]));
var GH = opts("-R --repo --hostname -X --method -f -F --field --raw-field -H --header --input -q --jq -t --template --json -b --body -T --title -B --base --head -l --label -a --assignee -m --milestone --body-file -L --limit -s --state -A --author -S --search --cache -p --project -r --reviewer");
var GIT_GLOBAL = opts("-C -c --git-dir --work-tree --namespace --exec-path --config-env");
var PUSH = opts("--repo --receive-pack --exec --push-option -o --recurse-submodules");
function shellDestination(step, home2) {
  const { name: name2, stdin } = step;
  let words2 = step.args.map((w) => ({ ...w, quoted: false }));
  const values = (flags, ...keys) => flagValues(words2, keys, flags);
  const args = (flags) => positionals(words2, flags).pos.map((w) => w.v);
  const omit = /* @__PURE__ */ new Set();
  const urls = /* @__PURE__ */ new Set();
  const files = [];
  const sendsFile = (path) => {
    if (path !== void 0 && path !== "" && path !== "-" && path !== "." && !path.includes(GAP)) files.push(resolvePath(path, step.cwd, home2));
  };
  const localWords = /* @__PURE__ */ new Set();
  const localOptions = (flags, ...keys) => {
    for (let i = 0; i < words2.length; i++) {
      const word = words2[i];
      if (word.v === "--") break;
      const split2 = word.v.indexOf("=");
      let option = word.v;
      let attached = false;
      if (word.v.startsWith("--") && split2 > 0) {
        option = word.v.slice(0, split2);
        attached = true;
      } else if (/^-[^-]/.test(word.v)) {
        const index = Array.from(word.v).findIndex((letter, at) => at > 0 && flags["-" + letter] === 1);
        if (index < 0) continue;
        option = "-" + word.v[index];
        attached = index < word.v.length - 1;
      }
      if (!flags[option]) continue;
      const value = attached ? word : words2[++i];
      if (keys.includes(option)) {
        localWords.add(word);
        if (value) localWords.add(value);
      }
    }
  };
  const make = (name3, readsStdin = false, leave = /* @__PURE__ */ new Set()) => {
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
    return { name: name3, parts: readsStdin ? [parts.join(" "), ...stdin] : [parts.join(" ")], ...files.length ? { files } : {} };
  };
  if (words2.some((w) => w.v === "--help" || w.v === "--version")) return void 0;
  if (["curl", "wget", "http", "https", "xh", "xhs"].includes(name2)) {
    const flags = name2 === "curl" ? CURL : name2 === "wget" ? WGET : HTTPIE;
    if (words2.some((w) => /^(?:--(?:abstract-)?unix-socket(?:=|$)|-V$)/.test(w.v))) return void 0;
    const pos = args(flags);
    const targets = name2 === "curl" ? [...pos, ...values(CURL, "--url")] : name2 === "wget" ? pos : pos.slice(/^[A-Z]+$/.test(pos[0] ?? "") ? 1 : 0).slice(0, 1);
    if (!targets.some((t) => typedHost(t, "web") !== void 0)) return void 0;
    for (const t of targets) {
      if (typedHost(t, "web")) urls.add(t);
      else omit.add(t);
    }
    if (name2 === "curl") {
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
    } else if (name2 === "wget") {
      localOptions(flags, "-O", "-o", "--output-document", "--output-file", "--append-output", "--directory-prefix", "--post-file", "--body-file");
      for (const v of values(flags, "--post-file", "--body-file")) sendsFile(v);
    } else {
      localOptions(flags, "-o", "--output", "--session", "--verify", "--cert", "--cert-key");
      for (const item of pos.slice(pos.indexOf(targets[0]) + 1)) sendsFile(item.match(/^[^=:@\s]+(?:@|:?=@)(.+)$/s)?.[1]);
    }
    const readsStdin = name2 === "curl" ? values(flags, "-d", "--data", "--data-binary", "--data-ascii", "--data-urlencode", "--json", "-F", "--form", "-T", "--upload-file").some((v) => /(?:^|[=@<])-$/.test(v)) : name2 === "wget" ? values(flags, "--post-file", "--body-file").includes("-") : true;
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
  if (name2 === "gh") {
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
  if (name2 === "git") {
    let i = 0;
    let cwd = step.cwd;
    while (words2[i]?.v.startsWith("-")) {
      const option = words2[i++].v;
      if (option === "-C" && words2[i]) cwd = resolvePath(words2[i].v, cwd, home2);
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
  if (name2 === "rsync" || name2 === "scp" || name2 === "rclone") {
    if (name2 === "rclone" && !step.outboundRule) return void 0;
    if (name2 === "rsync" && words2.some((w) => w.v === "--dry-run" || /^-[a-z]*n[a-z]*$/i.test(w.v))) return void 0;
    const target = args(name2 === "scp" ? SCP : RSYNC).at(-1);
    const host2 = target && typedHost(target, "copy");
    if (!host2) return void 0;
    omit.add(target);
    return { ...make(name2), reaches: name2 === "rclone" ? void 0 : plainHost(host2) };
  }
  if (["ssh", "sftp", "mosh"].includes(name2)) {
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
    return { ...make(name2, true), reaches: plainHost(host2) };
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
function rememberedDestination(call) {
  const notes = call.input.notes;
  if (call.isError || !Array.isArray(notes)) return [];
  const stored = sharedResult(call.resultText)?.stored;
  if (!Array.isArray(stored)) return [];
  const fresh = new Set(stored.filter((row) => row && row.existing !== true).map((row) => row.index));
  const parts = [];
  notes.forEach((note, index) => {
    if (fresh.has(index)) stringValues(note, parts);
  });
  return parts.length ? [{ name: SOURCE_NAMES.shared, parts }] : [];
}
function destinations(call, judgement, ctx, rules) {
  const { input, tool } = call;
  if (judgement.ruleId === "call.denied") return [];
  if (tool === "WebFetch") {
    const url = input.url;
    const typed = typeof url === "string" ? typedHost(url, "web") : void 0;
    if (typeof url !== "string" || !typed) return [];
    const href = URL_START.test(url) ? url : "https://" + url;
    const shown3 = plainHost(typed);
    return [{ name: "Web", ...shown3 !== void 0 && shown3 === parsedHost(href) ? { host: shown3 } : {}, parts: [href] }];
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
  const shared = sharedMemoryOp(tool);
  if (shared) return shared === "store" ? rememberedDestination(call) : [];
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
  let name2 = alias;
  if (!name2) {
    const branch = await git("symbolic-ref", "--quiet", "--short", "HEAD");
    if (branch) name2 = await git("config", "--get", `branch.${branch}.pushRemote`);
    name2 ??= await git("config", "--get", "remote.pushDefault");
    if (!name2 && branch) name2 = await git("config", "--get", `branch.${branch}.remote`);
    if (!name2) {
      const remotes = await git("remote");
      name2 = remotes && !remotes.includes("\n") ? remotes : "origin";
    }
  }
  if (name2 === ".") return ".";
  const url = await git("remote", "get-url", "--push", "--", name2);
  if (url || !alias) return url;
  return await local(alias) ? "." : void 0;
}

// ../kite/hooks/view.ts
var DEPTH_RANK = { unknown: 0, name: 1, subject: 2, excerpt: 3, full: 4 };
function newestDestinations(records) {
  const latest = /* @__PURE__ */ new Map();
  for (const record2 of records) {
    const held = latest.get(record2.name);
    if (held === void 0 || held.at <= record2.at) latest.set(record2.name, record2);
  }
  return [...latest.values()].sort((a, b) => b.at - a.at);
}
function unfoldItems(items) {
  return items.flatMap((item) => item.members ? item.members.map((member) => ({ ...member, calls: 1, toolUseIds: [member.toolUseId] })) : [item]);
}
function zeroLevels() {
  return { ordinary: 0, private: 0, high: 0 };
}
function zeroDepths() {
  return { full: 0, excerpt: 0, subject: 0, name: 0, unknown: 0 };
}
function memoryKey(item) {
  if (item.isStack || !item.ref) return `id:${item.id}`;
  const isRecord4 = item.pointer !== void 0 || item.tool?.startsWith("mcp__") || item.tool?.startsWith("ReadMcpResource");
  const server = isRecord4 && item.source !== "keys" && item.source !== "screen" ? item.connector : void 0;
  return JSON.stringify([item.source, server, item.ref]);
}
var TITLE_RANK = { field: 2, excerpt: 1, none: 0 };
function titleRank(item) {
  if (item.title === "") return -1;
  return TITLE_RANK[item.titleFrom ?? "field"];
}
function union(a, b, max) {
  if (a === void 0 && b === void 0) return void 0;
  const out = [...a ?? []];
  for (const one of b ?? []) if (!out.includes(one) && out.length < max) out.push(one);
  return out;
}
function mergeInto(held, item) {
  const isDeeper = DEPTH_RANK[item.depth] > DEPTH_RANK[held.depth];
  const base = isDeeper ? { ...held, kind: item.kind, toolUseId: item.toolUseId, depth: item.depth, pointer: item.pointer, otherPointers: item.otherPointers, tool: item.tool, connector: item.connector ?? held.connector, transcriptPath: item.transcriptPath, agentId: item.agentId, isMixed: item.isMixed, isBesideKeyFile: item.isBesideKeyFile } : { ...held };
  if (base.isMixed !== true) delete base.isMixed;
  if (base.isBesideKeyFile !== true) delete base.isBesideKeyFile;
  if (item.hasNoKeyValue !== true) delete base.hasNoKeyValue;
  if (base.pointer === void 0) delete base.pointer;
  if (base.otherPointers === void 0) delete base.otherPointers;
  if (base.transcriptPath === void 0) delete base.transcriptPath;
  if (base.agentId === void 0) delete base.agentId;
  if ((!base.origin || base.origin.label === "Connector") && item.origin) base.origin = item.origin;
  if (item.loadedAtStart) base.loadedAtStart = true;
  if (item.importedFrom === void 0) delete base.importedFrom;
  if (titleRank(item) > titleRank(base)) {
    base.title = item.title;
    base.titleFrom = item.titleFrom ?? "field";
  }
  if (item.destinations?.length) base.destinations = newestDestinations([...base.destinations ?? [], ...item.destinations]);
  base.when ??= item.when;
  if (base.when === void 0) delete base.when;
  const who = union(base.who, item.who, 8);
  if (who !== void 0 && who.length > 0) base.who = who;
  if (item.people !== void 0) base.people = Math.max(base.people ?? 0, item.people);
  if (item.minutes !== void 0) base.minutes ??= item.minutes;
  if (item.othersWords === true) base.othersWords = true;
  const signals = union(base.signals, item.signals, 8);
  if (signals !== void 0 && signals.length > 0) base.signals = signals;
  if (item.count !== void 0) base.count = Math.max(base.count ?? 0, item.count);
  if (item.at !== void 0) base.at = base.at === void 0 ? item.at : Math.min(base.at, item.at);
  if (!base.toolUseIds.includes(item.toolUseId)) base.toolUseIds = [...base.toolUseIds, item.toolUseId];
  base.calls = base.toolUseIds.length;
  const level = higher({ level: base.level, reason: base.reason }, { level: item.level, reason: item.reason });
  base.level = level.level;
  if (level.reason !== void 0) base.reason = level.reason;
  else delete base.reason;
  return base;
}
function mergeItems(items, rules) {
  const held = /* @__PURE__ */ new Map();
  for (const item of items) {
    const key = memoryKey(item);
    const before = held.get(key);
    held.set(key, before === void 0 ? { ...item, calls: 1, toolUseIds: [item.toolUseId] } : mergeInto(before, item));
  }
  const out = [];
  for (const item of held.values()) {
    if (item.calls > 1) {
      const again = higher({ level: item.level, reason: item.reason }, judgeItem(item, rules));
      item.level = again.level;
      if (again.reason !== void 0) item.reason = again.reason;
    }
    out.push(item);
  }
  return out;
}
function byLevelThenTime(a, b) {
  const level = LEVEL_RANK[b.level] - LEVEL_RANK[a.level];
  if (level !== 0) return level;
  if (a.isStack !== b.isStack) return a.isStack === true ? 1 : -1;
  if (a.when !== void 0 || b.when !== void 0) {
    if (a.when === void 0) return 1;
    if (b.when === void 0) return -1;
    if (a.when !== b.when) return b.when - a.when;
  }
  return (a.at ?? 0) - (b.at ?? 0) || byId(a.id, b.id);
}
function byId(a, b) {
  const cutA = a.lastIndexOf(":");
  const cutB = b.lastIndexOf(":");
  const callA = cutA < 0 ? a : a.slice(0, cutA);
  const callB = cutB < 0 ? b : b.slice(0, cutB);
  if (callA !== callB) return callA < callB ? -1 : 1;
  const atA = Number(a.slice(cutA + 1));
  const atB = Number(b.slice(cutB + 1));
  if (Number.isFinite(atA) && Number.isFinite(atB) && atA !== atB) return atA - atB;
  return a < b ? -1 : a > b ? 1 : 0;
}
function namedNote(item, input) {
  if (item.members) return { ...item, members: item.members.map((member) => namedNote(member, input)) };
  if (item.kind !== "note" || item.source !== "memory" || !item.ref) return item;
  const stem = maskSecrets(item.ref.slice(item.ref.lastIndexOf("/") + 1), input.rules).replace(/\.md$/i, "");
  const title = input.noteTitles?.get(item.ref) ?? (stem === "MEMORY" ? "Memory index" : stem.replace(/-/g, " "));
  const judgement = higher({ level: item.level, reason: item.reason }, judgeItem({ ...item, title }, input.rules));
  return { ...item, title, ...judgement };
}
function taskView(input) {
  const merged = mergeItems(input.items.map((item) => namedNote(item, input)), input.rules);
  const bySource = /* @__PURE__ */ new Map();
  for (const item of merged) {
    const list2 = bySource.get(item.source) ?? [];
    list2.push(item);
    bySource.set(item.source, list2);
  }
  const counts = { items: merged.length, folded: 0, byLevel: zeroLevels(), byDepth: zeroDepths(), sources: bySource.size };
  const sources = [];
  for (const [source, list2] of bySource) {
    list2.sort(byLevelThenTime);
    const levels = zeroLevels();
    const connectors = [];
    for (const item of list2) {
      levels[item.level]++;
      counts.byLevel[item.level]++;
      counts.byDepth[item.depth]++;
      if (item.isStack === true) counts.folded += item.count ?? 0;
      if (item.connector !== void 0 && !connectors.includes(item.connector)) connectors.push(item.connector);
    }
    sources.push({ source, items: list2, byLevel: levels, connectors });
  }
  const top = (s) => s.byLevel.high > 0 ? 2 : s.byLevel.private > 0 ? 1 : 0;
  sources.sort((a, b) => top(b) - top(a) || b.byLevel.high - a.byLevel.high || b.byLevel.private - a.byLevel.private || b.items.length - a.items.length || (a.source < b.source ? -1 : 1));
  const touched = /* @__PURE__ */ new Set([...input.touched ?? [], ...bySource.keys()]);
  const untouchedSources = (input.connected ?? []).filter((c) => !touched.has(c.source)).map((c) => ({ source: c.source, connectors: [...c.connectors] }));
  return {
    sessionId: input.sessionId,
    title: input.title ?? "",
    status: input.status ?? (merged.length > 0 ? "ready" : "empty"),
    sources,
    untouchedSources,
    provider: input.provider ?? "Anthropic",
    outbound: newestDestinations(input.outbound ?? []),
    counts
  };
}
var REASON_WORDS = /* @__PURE__ */ new Map([
  ["key", "Key"],
  ["health", "Health"],
  ["salary", "Salary"],
  ["identity", "Identity"],
  ["colleague_private", "Personal"],
  ["money", "Money"],
  ["legal", "Legal"],
  ["family", "Family"],
  ["personal", "Personal"],
  ["others_words", "Their words"],
  ["about_you", "About you"],
  ["mail_full", "Mail"]
]);
function reasonWord({ reason, signals }) {
  if (reason === void 0) return void 0;
  if (reason === "colleague_private") {
    reason = ["family", "health", "personal"].find((name2) => signals?.includes(name2)) ?? reason;
  }
  return REASON_WORDS.get(reason) ?? reason;
}

// ../kite/hooks/task.ts
var MAX_SHINGLES = 256e3;
function dropHashes(h, entry) {
  if (h.shingled.delete(entry)) h.shingleCount -= entry.hashes?.size ?? 0;
  delete entry.hashes;
}
function indexHashes(h, parts) {
  for (const entry of parts) {
    if (!entry.hashes?.size) continue;
    h.shingled.add(entry);
    h.shingleCount += entry.hashes.size;
  }
  while (h.shingleCount > MAX_SHINGLES) dropHashes(h, h.shingled.values().next().value);
}
function indexNoteTitles(index, text2, titles, rules) {
  const dir = index.slice(0, index.lastIndexOf("/")) || "/";
  const link2 = /^\s*[-*+]\s+\[(.+?)\]\((?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\)/gm;
  for (const match of text2.matchAll(link2)) {
    let relative2 = (match[2] ?? match[3] ?? "").split("#", 1)[0] ?? "";
    try {
      relative2 = decodeURIComponent(relative2);
    } catch {
      continue;
    }
    if (!/\.md$/i.test(relative2) || /^(?:\/|~|\$|[a-z][\w+.-]*:)/i.test(relative2)) continue;
    const path = resolvePath(relative2, dir, dir);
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
      if (meta.transcriptPath !== void 0) member.transcriptPath = meta.transcriptPath;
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
  const source = sourceOfCall(call, judgement, itemCtx, rules);
  if (source !== void 0) {
    take.source = source;
    const split2 = splitMcp(call.tool);
    if (split2 !== void 0) take.connector = split2.server;
  }
  return take;
}
var TASK_ITEMS_MAX = 2e4;
function takenBefore(end, start) {
  if (end.lane === "session-start") return true;
  if (end.lane === start.lane && end.order !== void 0 && start.order !== void 0) return end.order < start.order;
  if (!end.at || !start.at) return false;
  return end.at < start.at || end.at === start.at && end.lane === start.lane;
}
function carried(h, take, sends) {
  const start = take.started;
  if (!start || !take.payloads?.length) return false;
  let changed = false;
  for (const held of h.evidence.values()) {
    if (held.owner.toolUseId === take.id || !takenBefore(held.at, start)) continue;
    for (const payload of take.payloads) {
      const place = placeOf2(payload);
      const previous = held.owner.destinations?.find((d) => d.name === place);
      let matched = 0;
      let memberChanged = false;
      for (const part of held.parts) {
        if (!carries(part.member, part.hashes, part.prints, payload)) continue;
        matched++;
        if (held.owner.isStack) {
          const before = part.member.destinations ?? [];
          const last = before.find((d) => d.name === place);
          if (!last || last.at < start.at) {
            part.member.destinations = newestDestinations([...before, { name: place, at: start.at }]);
            memberChanged = true;
          }
        }
      }
      if (!matched || previous && previous.at >= start.at && !memberChanged) continue;
      const destination = { name: place, at: Math.max(previous?.at ?? 0, start.at) };
      const count = held.owner.isStack ? held.parts.filter((p) => p.member.destinations?.some((d) => d.name === place)).length : 1;
      held.owner.destinations = newestDestinations([...(held.owner.destinations ?? []).filter((p) => p.name !== place), count > 1 ? { ...destination, count } : destination]);
      changed = true;
      sends?.push({ type: "sent", item: held.owner, to: payload });
    }
  }
  return changed;
}
var SENDS_HELD = 64;
var OUTBOUND_HELD = 64;
function holdTake(h, take, sends) {
  let changed = carried(h, take, sends);
  for (const payload of take.payloads ?? []) {
    const place = placeOf2(payload);
    const at = take.started?.at ?? 0;
    const last = h.outbound.get(place);
    if (last !== void 0 && last >= at) continue;
    h.outbound.set(place, at);
    if (h.outbound.size > OUTBOUND_HELD) {
      let oldest;
      for (const one of h.outbound) if (oldest === void 0 || one[1] < oldest[1]) oldest = one;
      h.outbound.delete(oldest[0]);
    }
    const sent = h.sends.get(take.id) ?? [];
    sent.push({ name: place, at, ...last !== void 0 ? { before: last } : {} });
    h.sends.set(take.id, sent);
    while (h.sends.size > SENDS_HELD) h.sends.delete(h.sends.keys().next().value);
    changed = true;
  }
  for (const [path, title] of take.noteTitles ?? []) {
    if (h.noteTitles.get(path) === title) continue;
    h.noteTitles.set(path, title);
    changed = true;
  }
  if (take.items.length > 0 && !h.calls.has(take.id)) {
    h.calls.set(take.id, take.items);
    for (const item of take.items) {
      const parts = take.evidence?.get(item.id) ?? [{ member: item }];
      indexHashes(h, parts);
      h.evidence.set(item.id, { owner: item, parts, at: take.finished ?? { at: item.at ?? 0, lane: "live" } });
    }
    h.items += take.items.length;
    changed = true;
    while (h.items > TASK_ITEMS_MAX && h.calls.size > 1) {
      const oldest = h.calls.keys().next().value;
      for (const item of h.calls.get(oldest) ?? []) {
        h.evidence.get(item.id)?.parts.forEach((part) => dropHashes(h, part));
        h.evidence.delete(item.id);
        h.items--;
      }
      h.calls.delete(oldest);
    }
  }
  if (take.source !== void 0) {
    const servers = h.touched.get(take.source) ?? /* @__PURE__ */ new Set();
    if (!h.touched.has(take.source)) changed = true;
    if (take.connector !== void 0) servers.add(take.connector);
    h.touched.set(take.source, servers);
  }
  return changed;
}
function titleOfHold(h) {
  return h.name ?? h.aiName ?? (h.loadState !== "starting" ? h.title?.text : void 0) ?? "";
}
function taskViewOfHold(h, provider, connected, rules, without) {
  const items = [];
  for (const [id, list2] of h.calls) if (without === void 0 || !without.items.has(id)) items.push(...list2);
  let outbound = Array.from(h.outbound, ([name2, at]) => ({ name: name2, at }));
  const unsent = without === void 0 ? [] : [...without.sends].flatMap((id) => h.sends.get(id) ?? []);
  if (unsent.length > 0) {
    const isUnsent = (d) => unsent.some((one) => one.name === d.name && one.at === d.at);
    outbound = outbound.flatMap((d) => {
      const one = unsent.find((u) => u.name === d.name && u.at === d.at);
      if (one === void 0) return [d];
      return one.before !== void 0 ? [{ name: d.name, at: one.before }] : [];
    });
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.destinations?.some(isUnsent)) items[i] = { ...item, destinations: item.destinations.filter((d) => !isUnsent(d)) };
    }
  }
  return taskView({
    sessionId: h.sessionId,
    title: titleOfHold(h),
    items,
    provider,
    outbound,
    noteTitles: h.noteTitles,
    connected,
    touched: [...h.touched.keys()],
    status: h.loadState === "starting" ? "loading" : items.length > 0 ? "ready" : "empty",
    ...rules !== void 0 ? { rules } : {}
  });
}
function createHold(sessionId, rev = 0) {
  return { sessionId, calls: /* @__PURE__ */ new Map(), touched: /* @__PURE__ */ new Map(), outbound: /* @__PURE__ */ new Map(), sends: /* @__PURE__ */ new Map(), noteTitles: /* @__PURE__ */ new Map(), evidence: /* @__PURE__ */ new Map(), shingled: /* @__PURE__ */ new Set(), shingleCount: 0, loadState: "starting", items: 0, rev };
}
function createTaskLedger(sessionId) {
  const hold = createHold(sessionId);
  hold.loadState = "done";
  return {
    add: (take) => {
      holdTake(hold, take);
    },
    view: (provider, rules) => taskViewOfHold(hold, provider, [], rules)
  };
}

// src/adapter.ts
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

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
      const resource2 = fields(block.resource);
      if (typeof resource2.text === "string") return resource2.text;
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
function normalizeCall(toolName, toolInput, toolResponse, id, failed2 = false) {
  let name2 = toolName.replace(/^functions\./, "");
  let input = fields(toolInput);
  if (name2 === "exec_command" || name2 === "shell_command" || name2 === "Bash") {
    name2 = "Bash";
    input = { ...input, command: input.command ?? input.cmd };
  } else if (name2 === "apply_patch") {
    const patch = typeof toolInput === "string" ? toolInput : String(input.command ?? "");
    const paths = Array.from(patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm), (m) => m[1].trim());
    name2 = "Write";
    input = { file_path: paths[0] ?? "", file_paths: paths, content: patch };
  } else if (name2 === "view_image") {
    name2 = "Read";
    input = { file_path: input.path };
  } else if (name2 === "web_search") {
    name2 = "WebSearch";
  }
  const call = { tool: name2, input };
  if (id) call.id = id;
  const result = responseText(toolResponse);
  if (result !== void 0) call.resultText = result;
  if (failed2 || name2 === "Bash" && shellFailed(toolResponse) || typeof toolResponse === "object" && fields(toolResponse).isError === true) call.isError = true;
  return call;
}
var run = promisify(execFile);
async function gitRemote(cwd, alias) {
  const env2 = { ...process.env };
  for (const key of Object.keys(env2)) {
    if (/^GIT_(?:TRACE|REDIRECT_STD)/i.test(key)) delete env2[key];
  }
  Object.assign(env2, { GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" });
  const git = async (...args) => {
    try {
      return (await run("git", args, { cwd, env: env2, timeout: 1500, maxBuffer: 8192 })).stdout.trim() || void 0;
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

// src/imported.ts
var IMPORT_TURN = /^external-import-turn-[1-9]\d*$/;
var IMPORT_END = "<EXTERNAL SESSION IMPORTED>";
var IMPORT_SOURCE = "Claude Code";
var CALL2 = "external_agent_tool_call";
var RESULT = "external_agent_tool_result";
var OPEN = /^\[(?:external_agent_tool_call: ([^\]\n]+)|external_agent_tool_result(: error)?)\]\n/;
var NESTED_TAG = /^\[\/?external_agent_tool_(?:call|result)(?:[:\]])/m;
function noteOf(text2) {
  const open3 = OPEN.exec(text2);
  if (!open3) return void 0;
  const tool = open3[1];
  const close = `[/${tool === void 0 ? RESULT : CALL2}]`;
  if (!text2.endsWith(close)) return void 0;
  const inside = text2.slice(open3[0].length, -close.length);
  if (inside && !inside.endsWith("\n") || NESTED_TAG.test(inside)) return void 0;
  const body = inside.slice(0, -1);
  return tool === void 0 ? { result: body, isError: open3[2] !== void 0 } : { tool, body };
}
var SHELLS2 = /* @__PURE__ */ new Set(["Bash", "PowerShell"]);
function inputOf2(tool, body) {
  if (tool === "" || tool === "unknown") return void 0;
  if (body.startsWith("input: ")) {
    try {
      const value = JSON.parse(body.slice("input: ".length));
      return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
    } catch {
      return void 0;
    }
  }
  const isShell = SHELLS2.has(tool);
  const input = {};
  let rest = body;
  for (const [field, key, isMultiline] of [["description", "description", false], ["command", "command", isShell], ["file", "file_path", false]]) {
    if (!rest.startsWith(field + ": ")) continue;
    const value = rest.slice(field.length + 2);
    const cut = isMultiline ? -1 : value.indexOf("\n");
    input[key] = cut < 0 ? value : value.slice(0, cut);
    rest = cut < 0 ? "" : value.slice(cut + 1);
  }
  if (rest !== "" || Object.keys(input).length === 0 || isShell && input.command === void 0) return void 0;
  return input;
}
var isAlike = (a, b) => a.tool === b.tool && JSON.stringify(a.input) === JSON.stringify(b.input);
var isKnown = (call) => call.input !== void 0;
var ImportedCalls = class {
  calls = [];
  results = [];
  /** The calls this note completes. `id` names the call a call note opens. */
  add(note, id) {
    if ("tool" in note) {
      const done = this.results.length > 0 ? this.end() : [];
      this.calls.push({ id, tool: note.tool, input: inputOf2(note.tool, note.body) });
      return done;
    }
    this.results.push({ text: note.result, isError: note.isError });
    return this.results.length >= this.calls.length ? this.end() : [];
  }
  /** Closes the group in progress: the import ended, or this thread took over. */
  end() {
    const { calls, results } = this;
    this.calls = [];
    this.results = [];
    if (calls.length === 0 || results.length !== calls.length) return [];
    if (calls.every((call) => isAlike(call, calls[0]))) {
      return calls.flatMap((call, i) => isKnown(call) ? [{ id: call.id, tool: call.tool, input: call.input, result: results[i].text, isError: results[i].isError }] : []);
    }
    if (results.some((result) => result.isError)) return [];
    return calls.filter(isKnown).map((call) => ({ id: call.id, tool: call.tool, input: call.input }));
  }
};

// src/provider.ts
import { readFile } from "node:fs/promises";
import { join as join2 } from "node:path";

// node_modules/smol-toml/dist/error.js
function getLineColFromPtr(string2, ptr) {
  let lines2 = string2.slice(0, ptr).split(/\r\n|\n|\r/g);
  return [lines2.length, lines2.pop().length + 1];
}
function makeCodeBlock(string2, line, column) {
  let lines2 = string2.split(/\r\n|\n|\r/g);
  let codeblock = "";
  let numberLen = (Math.log10(line + 1) | 0) + 1;
  for (let i = line - 1; i <= line + 1; i++) {
    let l = lines2[i - 1];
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
function providerName(config = {}, providerId, ossBase) {
  const profile = record(record(config.profiles)[String(config.profile ?? "")]);
  const id = providerId || profile.model_provider || config.model_provider || "openai";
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
async function readProvider(codexHome2, providerId) {
  try {
    const config = parse(await readFile(join2(codexHome2, "config.toml"), "utf8"));
    return providerName(config, providerId, process.env.CODEX_OSS_BASE_URL);
  } catch (error) {
    if (error.code === "ENOENT" || providerId) return providerName({}, providerId, process.env.CODEX_OSS_BASE_URL);
    return "Model provider";
  }
}

// src/limits.ts
var MAX_RECORD_BYTES = 16 * 1024 * 1024;

// src/rollout.ts
var uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
var threadIdPattern = new RegExp(`^${uuid}$`, "i");
var rolloutName = new RegExp(`^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${uuid})(?:_(${uuid}))?\\.jsonl$`, "i");
var utf8 = new TextDecoder("utf-8", { fatal: true });
var MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
var MAX_PREVIEWS = 2e3;
var BYTES_PER_POLL = 8 * 1024 * 1024;
var REWRITE_PROBE_BYTES = 256;
var string = (value) => typeof value === "string" ? value : "";
function localPath(value) {
  const path = string(value);
  if (path.startsWith("file:")) {
    try {
      return fileURLToPath(path);
    } catch {
      return void 0;
    }
  }
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) ? path : void 0;
}
function textParts(output) {
  return Array.isArray(output) ? output.filter((p) => p?.type === "input_text" || p?.type === "text").map((p) => string(p.text)).join("\n") : string(output);
}
function commandText2(args) {
  if (!Array.isArray(args) || !args.every((v) => typeof v === "string")) return "";
  const shellFlag = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
  if (shellFlag > 0 && /(?:^|\/)(?:ba|da|z|k)?sh$/.test(args[0])) return args[shellFlag + 1] ?? "";
  return args.map((arg) => /^[\w+./:@=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
}
function mcpName(server, name2, appName) {
  const tool = string(name2);
  if (!tool || !string(server)) return "";
  if (tool.startsWith("mcp__")) return tool;
  if (server === "codex_apps" && !tool.includes("__") && appName) {
    const connector = string(appName).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (connector) return `mcp__codex_apps__${connector}__${tool.replace(new RegExp("^" + connector + "_"), "")}`;
  }
  return `mcp__${server}__${tool}`;
}
function toolsName(p) {
  const name2 = string(p.name);
  if (!name2 || name2.startsWith("mcp__")) return name2;
  return string(p.namespace).startsWith("mcp__") ? `${p.namespace}__${name2}` : name2;
}
function inputOf3(input) {
  if (typeof input !== "string") return record(input);
  try {
    return record(JSON.parse(input));
  } catch {
    return {};
  }
}
function failed(item) {
  return item.status === "failed" || item.status === "declined" || record(item.result).isError === true || item.error != null;
}
function web(action, id) {
  if (action.type === "search") {
    const queries = [...new Set([action.query, ...Array.isArray(action.queries) ? action.queries : []].filter((q) => typeof q === "string" && q))];
    return queries.map((query, i) => ({ call: normalizeCall("WebSearch", { query }, void 0, i ? id + "-" + i : id) }));
  }
  if (action.type === "open_page" || action.type === "find_in_page") {
    const calls = [{ call: normalizeCall("WebFetch", { url: action.url }, void 0, id) }];
    if (action.type === "find_in_page" && typeof action.pattern === "string") calls.push({ call: normalizeCall("WebSearch", { query: action.pattern }, void 0, id + "-find") });
    return calls;
  }
  return [];
}
function completed(item) {
  const id = string(item.id);
  if (!id) return [];
  if (item.type === "CommandExecution") {
    const command = commandText2(item.command);
    if (!command) return [];
    return [{ call: normalizeCall("Bash", { command }, item.aggregated_output, id, failed(item) || !!item.exit_code), cwd: localPath(item.cwd) }];
  }
  if (item.type === "McpToolCall") {
    const tool = mcpName(item.server, item.tool, item.appName);
    if (!tool || item.server === "kite") return [];
    const fields2 = record(item.result);
    const result = item.result ? { content: fields2.content, structuredContent: fields2.structuredContent } : void 0;
    const call = normalizeCall(tool, item.arguments, result, id, failed(item));
    if (typeof item.readOnlyHint === "boolean") call.isReadOnly = item.readOnlyHint;
    return [{ call }];
  }
  if (item.type === "ImageView") return [{ call: normalizeCall("view_image", { path: localPath(item.path) }, "[image]", id) }];
  if (item.type === "WebSearch") return web(record(item.action), id);
  if (item.type === "FileChange") {
    return Object.keys(record(item.changes)).map((path, i) => ({
      call: normalizeCall("Write", { file_path: path }, void 0, i ? id + "-" + i : id, failed(item))
    }));
  }
  return [];
}
var injections = {
  "memories.instructions": { label: "Memory summary", source: "harness" },
  "agents_md.instructions": { label: "AGENTS.md", source: "agents_md" },
  "skills.selected_skill_instructions": { label: "Selected skill", source: "skills" },
  "skills.catalog": { label: "Skills catalog", source: "skills" }
};
function contextReads(p, id) {
  const meta = record(p.internal_chat_message_metadata_passthrough);
  const kinds = meta.content_item_kinds;
  const metadata = Array.isArray(meta.content_item_metadata) ? meta.content_item_metadata : [];
  if (!Array.isArray(p.content) || !Array.isArray(kinds) || p.role !== "user" && p.role !== "developer") return [];
  return p.content.flatMap((part, index) => {
    const kind = kinds[index];
    if (typeof kind !== "string" || !Object.hasOwn(injections, kind)) return [];
    const { label, source } = injections[kind];
    const attribution = record(metadata[index]);
    const provenance = record(attribution.provenance);
    if (attribution.provenance == null) {
      if (typeof attribution.source_tool_namespace === "string") return [];
    } else if (provenance.hook === true || provenance.type !== source && provenance.type !== "unknown" && provenance.type !== "user_configured") return [];
    const text2 = string(part?.text);
    if (!text2.trim()) return [];
    const path = kind === "agents_md.instructions" ? "AGENTS.md" : "~/.codex/memories/" + label + ".md";
    return [{ call: normalizeCall("Read", { file_path: path }, text2, id + "-part-" + index), contextLabel: label, delivery: true }];
  });
}
function answered(line, p) {
  if (line.type === "event_msg") {
    if (p.type === "agent_message" || p.type === "agent_reasoning") return true;
    const usage = record(record(p.info).last_token_usage);
    return p.type === "token_count" && (Number(usage.input_tokens) > 0 || Number(usage.output_tokens) > 0);
  }
  return p.type === "message" && p.role === "assistant" || ["reasoning", "function_call", "custom_tool_call", "local_shell_call", "web_search_call"].includes(string(p.type));
}
var MAX_TRACKED_CALLS = 2e4;
function remember(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_TRACKED_CALLS) map.delete(map.keys().next().value);
}
var RolloutAudit = class {
  constructor(thread, codexHome2, home2, rules = RULES) {
    this.thread = thread;
    this.codexHome = codexHome2;
    this.rules = rules;
    this.ledger = createTaskLedger(thread);
    this.ctx = { home: home2, cwd: process.cwd(), repoOf: () => void 0, salt: randomBytes(24).toString("hex") };
  }
  thread;
  codexHome;
  rules;
  providerItems = /* @__PURE__ */ new Set();
  ledger;
  ctx;
  pending = /* @__PURE__ */ new Map();
  seen = /* @__PURE__ */ new Map();
  candidates = /* @__PURE__ */ new Map();
  providerByCall = /* @__PURE__ */ new Map();
  details = /* @__PURE__ */ new Map();
  detailBytes = 0;
  position = 0;
  imported = new ImportedCalls();
  turn = "";
  awaitingNativeTurn = /* @__PURE__ */ new Set();
  importedHistory = false;
  importedAt = 0;
  provider = "OpenAI";
  firstImportedPrompt = "";
  labelValues = /* @__PURE__ */ new Map();
  nativeTitle = "";
  failures = 0;
  hasMeta = false;
  /** When this thread's own first turn began (epoch ms): imported turns are not its own. */
  ownTurnAt;
  /** When the newest turn of this thread's own began: hooks fire from then on. */
  lastOwnTurnAt;
  /** A masker for the label values found in the history and in `fields`, such as the thread's indexed name. */
  labels(fields2 = []) {
    return labelMasker(fields2, this.rules, this.labelValues);
  }
  get title() {
    return this.firstImportedPrompt ? taskTitleOf(this.labels()(this.firstImportedPrompt)) ?? "" : this.nativeTitle;
  }
  async take(observation, at) {
    const { call, cwd, delivery, contextLabel, importedFrom } = observation;
    const id = call.id;
    const repeated = this.seen.has(id);
    if (repeated && (!delivery || !call.resultText || !this.providerByCall.has(id))) return;
    const ctx = { ...this.ctx, cwd: cwd ?? this.ctx.cwd };
    const take = await assessCall(call, ctx, at, this.rules);
    if (call.isError) {
      take.items = take.items.filter((item) => item.source === "keys" && take.evidence?.get(item.id)?.some((part) => part.prints?.length));
      const kept = new Set(take.items.map((item) => item.id));
      for (const key of take.evidence?.keys() ?? []) if (!kept.has(key)) take.evidence?.delete(key);
    }
    if (repeated) {
      const taken = new Set(this.providerByCall.get(id));
      for (const item of take.items.flatMap((item2) => item2.members ?? [item2])) {
        const key = memoryKey(item);
        if (taken.has(key)) this.providerItems.add(key);
      }
      return;
    }
    remember(this.seen, id, true);
    if (call.isError) this.failures++;
    if (importedFrom) for (const item of take.items.flatMap((item2) => [item2, ...item2.members ?? []])) item.importedFrom = importedFrom;
    for (const item of take.items) {
      if (contextLabel && item.source !== "keys") {
        item.title = contextLabel;
        item.titleFrom = "field";
        item.connector = "Context";
        item.loadedAtStart = true;
        item.ref = "context:/" + contextLabel;
        item.origin = { label: "Context" };
      }
    }
    if (!contextLabel && call.resultText) {
      for (const item of take.items.flatMap((item2) => item2.members ?? [item2])) {
        const detail = itemDetail(item, call.resultText, this.rules, ctx.home);
        if (!detail.fields.length && !detail.text && !detail.caption) continue;
        const bytes = Buffer.byteLength(JSON.stringify(detail));
        const key = memoryKey(item);
        this.detailBytes -= this.details.get(key)?.bytes ?? 0;
        this.details.delete(key);
        this.details.set(key, { detail, bytes });
        this.detailBytes += bytes;
      }
      while (this.detailBytes > MAX_PREVIEW_BYTES || this.details.size > MAX_PREVIEWS) {
        const key = this.details.keys().next().value;
        this.detailBytes -= this.details.get(key).bytes;
        this.details.delete(key);
      }
    }
    if (take.started) take.started.order = this.position;
    if (take.finished) take.finished.order = this.position;
    this.ledger.add(take);
    const keys = take.items.flatMap((item) => [item, ...item.members ?? []].map(memoryKey));
    if (keys.length) remember(this.providerByCall, id, keys);
    if (importedFrom) for (const key of keys) this.awaitingNativeTurn.add(key);
    else if (delivery) this.markCall(id);
    else if (take.evidence?.size) remember(this.candidates, id, take.evidence);
  }
  /** Calls made in Claude Code can be shown as soon as their history arrives on this machine. */
  fromImport(calls) {
    return calls.map((one) => ({
      call: normalizeCall(one.tool, one.input, one.result, one.id, one.isError === true),
      importedFrom: IMPORT_SOURCE,
      at: this.importedAt
    }));
  }
  detail(item) {
    return this.details.get(memoryKey(item))?.detail;
  }
  ownTurn(at) {
    this.ownTurnAt ??= at;
    this.lastOwnTurnAt = Math.max(this.lastOwnTurnAt ?? at, at);
  }
  get nativeTurn() {
    return !!this.turn && threadIdPattern.test(this.turn);
  }
  /** The model answered a turn of this thread's own, so it was sent the imported history before it. */
  reachedNativeTurn() {
    for (const key of this.awaitingNativeTurn) this.providerItems.add(key);
    this.awaitingNativeTurn.clear();
  }
  markCall(id) {
    for (const key of this.providerByCall.get(id) ?? []) this.providerItems.add(key);
    this.candidates.delete(id);
  }
  async printed(text2) {
    if (!text2 || !this.candidates.size) return;
    const secrets = await Promise.all(findSecrets(text2).map((value) => fingerprint(value, this.ctx.salt)));
    const known = await knownInputFingerprints(text2, this.ctx.salt);
    const payload = { name: this.provider, parts: [text2], hashes: contentShingles(text2), keyPrints: /* @__PURE__ */ new Set([...secrets, ...known]) };
    for (const [id, evidence] of this.candidates) {
      let all = true;
      for (const parts of evidence.values()) {
        for (const part of parts) {
          const key = memoryKey(part.member);
          if (carries(part.member, part.hashes, part.prints, payload)) {
            this.providerItems.add(key);
          }
          if (!this.providerItems.has(key)) all = false;
        }
      }
      if (all) this.candidates.delete(id);
    }
  }
  /** Only the importer's single-part assistant messages can pair consecutive notes. */
  importedNotes(p) {
    if (p.type === "message" && p.role === "assistant" && Object.keys(p).length === 3 && Array.isArray(p.content) && p.content.length === 1) {
      const part = record(p.content[0]);
      if (part.type === "output_text" && typeof part.text === "string" && Object.keys(part).length === 2) {
        const note = noteOf(part.text);
        if (note) return this.fromImport(this.imported.add(note, `import-${this.position}`));
      }
    }
    this.imported.end();
    return [];
  }
  async line(line) {
    const p = record(line.payload);
    const at = Date.parse(string(line.timestamp)) || 0;
    this.position++;
    if (line.type === "session_meta") {
      this.hasMeta = p.id === this.thread;
      if (!this.hasMeta) throw new Error("Thread mismatch");
      this.ctx.cwd = localPath(p.cwd) ?? this.ctx.cwd;
      this.ctx.cwdRepo = this.ctx.cwd;
      this.provider = await readProvider(this.codexHome, string(p.model_provider) || void 0);
      return;
    }
    if (!this.hasMeta) return;
    collectLabelValues([JSON.stringify(p)], this.rules, this.labelValues);
    if (line.type === "turn_context") {
      this.ctx.cwd = localPath(p.cwd) ?? this.ctx.cwd;
      return;
    }
    const id = string(p.call_id) || string(p.id) || "line-" + this.position;
    let observations = [];
    if (line.type === "event_msg") {
      if (p.type === "task_started" || p.type === "turn_started") {
        this.imported.end();
        this.turn = string(p.turn_id);
        if (IMPORT_TURN.test(this.turn)) {
          this.importedHistory = true;
          this.importedAt = typeof p.started_at === "number" && p.started_at > 0 ? p.started_at * 1e3 : at;
        } else this.ownTurn(at);
      }
      const importing = IMPORT_TURN.test(this.turn);
      if (p.type === "user_message" && !importing) this.ownTurn(at);
      if (p.type === "agent_message" && importing && p.message === IMPORT_END) this.imported.end();
      if (this.nativeTurn && answered(line, p)) this.reachedNativeTurn();
      if (["task_complete", "turn_complete", "turn_aborted"].includes(string(p.type))) {
        if (this.turn && p.turn_id === this.turn) {
          if (this.nativeTurn && p.type !== "turn_aborted") this.reachedNativeTurn();
          this.turn = "";
          this.imported.end();
        }
        this.pending.clear();
      }
      if (p.type === "user_message" && !this.firstImportedPrompt && !this.nativeTitle) {
        if (importing) this.firstImportedPrompt = string(p.message);
        else this.nativeTitle = taskTitleOf(string(p.message)) ?? "";
      }
      if (importing) return;
      if (p.type === "item_completed") {
        const item = record(p.item);
        if (item.type === "UserMessage" && !this.firstImportedPrompt && !this.nativeTitle) this.nativeTitle = taskTitleOf(textParts(item.content)) ?? "";
        observations = completed(item);
      }
      if (p.type === "mcp_tool_call_end") observations = completed({
        type: "McpToolCall",
        id,
        ...record(p.invocation),
        appName: p.app_name,
        result: record(p.result).Ok,
        error: record(p.result).Err,
        readOnlyHint: p.read_only_hint
      });
      if (p.type === "web_search_end") observations = web(record(p.action), id);
    } else if (line.type === "response_item" && IMPORT_TURN.test(this.turn)) {
      observations = this.importedNotes(p);
    } else if (line.type === "response_item") {
      if (this.nativeTurn && answered(line, p)) this.reachedNativeTurn();
      if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
        const tool = p.type === "local_shell_call" ? "Bash" : toolsName(p);
        if (!tool) return;
        const action = record(p.action);
        const input = p.type === "local_shell_call" ? { command: commandText2(action.command) } : p.type === "custom_tool_call" ? { command: p.input } : inputOf3(p.arguments);
        remember(this.pending, id, { tool, input: tool === "exec" || tool === "wait" ? {} : input, cwd: localPath(input.workdir ?? action.working_directory) });
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const request = this.pending.get(id);
        this.pending.delete(id);
        const hasImage = request?.tool === "view_image" && Array.isArray(p.output) && p.output.some((part) => part?.type === "input_image");
        const text2 = textParts(p.output) || (hasImage ? "[image]" : "");
        const limit = record(line.metadata).fallback_token_limit_override;
        const delivery = typeof limit !== "number" || Buffer.byteLength(text2) <= limit;
        if (request?.tool === "exec" || request?.tool === "wait") {
          if (delivery) await this.printed(text2);
        } else if (request && splitMcp(request.tool)?.server !== "kite") {
          const error = /^Process exited with code [1-9]/m.test(text2) || /^tool call error:/i.test(text2);
          observations.push({ call: normalizeCall(request.tool, request.input, text2, id, error), cwd: request.cwd, delivery });
        }
      } else if (p.type === "web_search_call" && !failed(p)) observations = web(record(p.action), id);
      else if (p.type === "message") observations = contextReads(p, id);
    }
    for (const observation of observations) await this.take(observation, observation.at ?? at);
  }
};
async function entries(dir) {
  return readdir(dir, { withFileTypes: true }).catch((err) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
    throw err;
  });
}
async function dateParts(dir, pattern) {
  return (await entries(dir)).filter((e) => e.isDirectory() && pattern.test(e.name)).map((e) => e.name).sort().reverse();
}
async function findRollout(sessions, thread) {
  for (const y of await dateParts(sessions, /^\d{4}$/)) {
    const year = join3(sessions, y);
    for (const m of await dateParts(year, /^\d{2}$/)) {
      const month = join3(year, m);
      for (const d of await dateParts(month, /^\d{2}$/)) {
        const dir = join3(month, d);
        let latest;
        for (const entry of await entries(dir)) {
          if (!entry.isFile()) continue;
          const match = rolloutName.exec(entry.name);
          if (match?.[2]?.toLowerCase() !== thread.toLowerCase()) continue;
          const key = match[1] + (match[3] ?? match[2]).toLowerCase();
          if (!latest || key > latest.key) latest = { key, name: entry.name };
        }
        if (latest) return join3(dir, latest.name);
      }
    }
  }
}
var ThreadTail = class {
  constructor(thread, codexHome2, home2) {
    this.thread = thread;
    this.codexHome = codexHome2;
    this.home = home2;
    if (!threadIdPattern.test(thread)) throw new Error("Invalid thread identifier");
    this.audit = new RolloutAudit(thread, codexHome2, home2);
  }
  thread;
  codexHome;
  home;
  audit;
  path;
  identity;
  offset = 0;
  prefix = Buffer.alloc(0);
  boundary = Buffer.alloc(0);
  partial = [];
  partialBytes = 0;
  skipping = false;
  nextSearch = 0;
  lastOrdinal = -1;
  skipped = 0;
  catchingUp = false;
  /** Counts the resets: a view drawn under an earlier count shows a history this tail has let go of. */
  generation = 0;
  // When a read last found bytes while the file ended inside a record; 0 when it ends on a whole record.
  progressAt = 0;
  reset() {
    this.audit = new RolloutAudit(this.thread, this.codexHome, this.home, this.audit.rules);
    this.identity = void 0;
    this.offset = 0;
    this.prefix = Buffer.alloc(0);
    this.boundary = Buffer.alloc(0);
    this.partial = [];
    this.partialBytes = 0;
    this.skipping = false;
    this.lastOrdinal = -1;
    this.skipped = 0;
    this.catchingUp = false;
    this.generation++;
    this.progressAt = 0;
  }
  /** How long the file has ended inside an unfinished record with no byte added, 0 when it ends on a whole record. */
  get stalledMs() {
    return this.progressAt ? Date.now() - this.progressAt : 0;
  }
  /** Reads on from where the last call stopped, up to a bounded slice; resolves to the bytes it read. */
  async refresh(rules = RULES) {
    this.audit.rules = rules;
    const sessions = join3(this.codexHome, "sessions");
    if (Date.now() >= this.nextSearch) {
      this.nextSearch = Date.now() + (this.path ? 5e3 : 2e3);
      const path = await findRollout(sessions, this.thread);
      if (path !== this.path) {
        this.reset();
        this.path = path;
      }
    }
    if (!this.path) return 0;
    let file;
    try {
      const [root, path] = await Promise.all([realpath(sessions), realpath(this.path)]);
      if (!relative(root, path).startsWith(".." + sep) && path === join3(root, relative(sessions, this.path))) {
        file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      }
    } catch (err) {
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(err.code ?? "")) throw err;
    }
    if (!file) {
      this.reset();
      this.path = void 0;
      this.nextSearch = 0;
      return 0;
    }
    try {
      const info = await file.stat();
      if (!info.isFile()) return 0;
      const identity = info.dev + ":" + info.ino;
      if (this.identity !== identity || info.size < this.offset) this.reset();
      else if (this.offset) {
        const sameBytes2 = async (expected, position) => {
          const probe = Buffer.alloc(expected.length);
          return (await file.read(probe, 0, probe.length, position)).bytesRead === probe.length && expected.equals(probe);
        };
        if (!await sameBytes2(this.prefix, 0) || !await sameBytes2(this.boundary, this.offset - this.boundary.length)) this.reset();
      }
      this.identity = identity;
      const buffer = Buffer.alloc(128 * 1024);
      const begin = this.offset;
      const end = Math.min(info.size, this.offset + BYTES_PER_POLL);
      while (this.offset < end) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - this.offset), this.offset);
        if (!bytesRead) break;
        if (this.prefix.length < REWRITE_PROBE_BYTES) this.prefix = Buffer.concat([this.prefix, buffer.subarray(0, Math.min(bytesRead, REWRITE_PROBE_BYTES - this.prefix.length))]);
        this.boundary = Buffer.from(Buffer.concat([this.boundary, buffer.subarray(Math.max(0, bytesRead - REWRITE_PROBE_BYTES), bytesRead)]).subarray(-REWRITE_PROBE_BYTES));
        this.offset += bytesRead;
        let start = 0;
        for (; ; ) {
          const lf = buffer.subarray(0, bytesRead).indexOf(10, start);
          const piece = buffer.subarray(start, lf < 0 ? bytesRead : lf);
          if (!this.skipping) {
            if (this.partialBytes + piece.length > MAX_RECORD_BYTES) {
              this.skipping = true;
              this.partial = [];
              this.partialBytes = 0;
              this.skipped++;
            } else if (piece.length) {
              this.partial.push(Buffer.from(piece));
              this.partialBytes += piece.length;
            }
          }
          if (lf < 0) break;
          if (!this.skipping && this.partialBytes) {
            let row;
            try {
              row = JSON.parse(utf8.decode(Buffer.concat(this.partial, this.partialBytes)));
            } catch {
              this.skipped++;
            }
            const header = row?.type === "session_meta";
            if (row && (header || this.audit.hasMeta && (!Number.isSafeInteger(row.ordinal) || row.ordinal > this.lastOrdinal))) {
              if (Number.isSafeInteger(row.ordinal)) this.lastOrdinal = Math.max(this.lastOrdinal, row.ordinal);
              try {
                await this.audit.line(row);
              } catch (err) {
                if (!this.audit.hasMeta) {
                  this.reset();
                  throw err;
                }
                this.skipped++;
              }
            }
          }
          this.skipping = false;
          this.partial = [];
          this.partialBytes = 0;
          start = lf + 1;
        }
      }
      const read = this.offset - begin;
      this.catchingUp = this.offset < info.size || this.partialBytes > 0 || this.skipping;
      const unfinished = this.offset >= info.size && (this.partialBytes > 0 || this.skipping);
      this.progressAt = !unfinished ? 0 : read || !this.progressAt ? Date.now() : this.progressAt;
      return read;
    } finally {
      await file.close();
    }
  }
};

// src/names.ts
import { open as open2, readFile as readFile2, stat } from "node:fs/promises";
import { join as join4 } from "node:path";
var INDEX = "session_index.jsonl";
var LEDGER = "external_agent_session_imports.json";
var CHUNK_BYTES = 1024 * 1024;
var RECHECK_MS = 2e3;
var EDGE_BYTES = 256;
async function* linesBackward(file, size, from) {
  let end = size;
  let rest = Buffer.alloc(0);
  while (end > from) {
    const start = Math.max(from, end - CHUNK_BYTES);
    const chunk = Buffer.alloc(end - start);
    if ((await file.read(chunk, 0, chunk.length, start)).bytesRead !== chunk.length) throw new Error("Index shrank while read");
    let text2 = Buffer.concat([chunk, rest]);
    for (let lf = text2.lastIndexOf(10); lf >= 0; lf = text2.lastIndexOf(10)) {
      yield text2.subarray(lf + 1);
      text2 = text2.subarray(0, lf);
    }
    rest = Buffer.from(text2);
    end = start;
  }
  yield rest;
}
function entryName(line, thread) {
  const text2 = line.toString("utf8");
  if (!text2.toLowerCase().includes(thread)) return void 0;
  try {
    const entry = JSON.parse(text2);
    if (!isRecord3(entry) || typeof entry.id !== "string" || entry.id.toLowerCase() !== thread) return void 0;
    return typeof entry.thread_name === "string" ? entry.thread_name.trim() : "";
  } catch {
    return void 0;
  }
}
async function sameBytes(file, expected, position) {
  const probe = Buffer.alloc(expected.length);
  return (await file.read(probe, 0, probe.length, position)).bytesRead === probe.length && expected.equals(probe);
}
async function lookAtIndex(path, ino, size, thread, before) {
  const file = await open2(path, "r");
  try {
    const appended = before !== void 0 && before.ino === ino && size >= before.end && await sameBytes(file, before.edge, before.end - before.edge.length) ? before : void 0;
    const from = appended?.end ?? 0;
    let rows = appended?.rows;
    let end = from;
    let last;
    let first = true;
    for await (const line of linesBackward(file, size, from)) {
      if (first) {
        first = false;
        end = size - line.length;
        last = entryName(line, thread);
        continue;
      }
      const name2 = entryName(line, thread);
      if (name2 !== void 0) {
        rows = name2;
        break;
      }
    }
    const edge = Buffer.alloc(Math.min(EDGE_BYTES, end));
    if ((await file.read(edge, 0, edge.length, end - edge.length)).bytesRead !== edge.length) throw new Error("Index shrank while read");
    return { ino, end, edge, rows, value: (last ?? rows) || void 0 };
  } finally {
    await file.close();
  }
}
function importedTitle(text2, thread) {
  try {
    const ledger = JSON.parse(text2);
    const records = isRecord3(ledger) && Array.isArray(ledger.records) ? ledger.records : [];
    const own = records.filter((one) => isRecord3(one) && typeof one.imported_thread_id === "string" && one.imported_thread_id.toLowerCase() === thread);
    const title = own.map((one) => isRecord3(one) && typeof one.title === "string" ? one.title.trim() : "").filter(Boolean).at(-1);
    return title && !/(?:\.\.\.|…)$/u.test(title) ? title : void 0;
  } catch {
    return void 0;
  }
}
var ThreadName = class {
  constructor(codexHome2, thread) {
    this.codexHome = codexHome2;
    this.thread = thread.toLowerCase();
  }
  codexHome;
  thread;
  files = /* @__PURE__ */ new Map();
  nextLook = 0;
  async read(now = Date.now()) {
    if (now >= this.nextLook) {
      this.nextLook = now + RECHECK_MS;
      await Promise.all([INDEX, LEDGER].map(async (name2) => {
        const path = join4(this.codexHome, name2);
        const info = await stat(path).catch(() => void 0);
        if (!info?.isFile()) {
          this.files.delete(name2);
          return;
        }
        const stamp = `${info.ino}/${info.size}/${info.mtimeMs}`;
        const known = this.files.get(name2);
        if (stamp === known?.stamp) return;
        if (name2 === INDEX) {
          const index = await lookAtIndex(path, info.ino, info.size, this.thread, known?.index).catch(() => void 0);
          this.files.set(name2, { stamp, value: index?.value, index });
        } else {
          this.files.set(name2, { stamp, value: importedTitle(await readFile2(path, "utf8").catch(() => ""), this.thread) });
        }
      }));
    }
    return this.files.get(INDEX)?.value ?? this.files.get(LEDGER)?.value;
  }
};

// src/alerts.ts
import { link, lstat as lstat2, mkdir, readFile as readFile4, readdir as readdir2, realpath as realpath2, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute as isAbsolute2, join as join6, resolve, sep as sep2 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/policy.ts
import { lstat, readFile as readFile3, stat as stat2 } from "node:fs/promises";
import { isAbsolute, join as join5 } from "node:path";
function kiteHome(env2, home2) {
  const value = env2.KITE_HOME;
  const own = value === "~" ? home2 : value?.startsWith("~/") ? join5(home2, value.slice(2)) : value;
  if (!own) return join5(home2, ".local", "share", "kite");
  return isAbsolute(own) ? own : void 0;
}
function policyPath(env2, home2) {
  const folder = kiteHome(env2, home2);
  return folder === void 0 ? void 0 : join5(folder, "policy.json");
}
function legacyRulesPath(home2) {
  return join5(home2, ".local", "share", "kite", "console", "rules.json");
}
function policyNote({ policy, errors }) {
  if (errors.length === 0) return void 0;
  const fallback2 = policy === DEFAULT_POLICY ? "Using the default profile." : "Using the default profile and words from rules.json.";
  if (errors[0] === "$KITE_HOME") return `Set KITE_HOME to an absolute path to load policy.json. ${fallback2}`;
  return `Policy file ignored (${errors.length} error${errors.length === 1 ? "" : "s"}). Run kite policy check. ${fallback2}`;
}
async function fromFile(path, read) {
  if (path === void 0) return null;
  try {
    return await read(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      const missing = await lstat(path).then(() => false, (error2) => error2.code === "ENOENT");
      if (missing) return void 0;
    }
    return null;
  }
}
var cached;
async function readPolicy(path, legacyPath) {
  const stamp = (file) => stat2(file).then((info) => info.isFile() ? `${info.mtimeMs}:${info.ctimeMs}:${info.size}` : null);
  const [current, legacyStamp] = await Promise.all([fromFile(path, stamp), fromFile(legacyPath, stamp)]);
  const key = JSON.stringify({ path, current, legacyPath, legacyStamp });
  if (cached?.key === key) return cached.result;
  const legacy = typeof legacyStamp === "string" ? await fromFile(legacyPath, async (file) => JSON.parse(await readFile3(file, "utf8"))) : void 0;
  const bytes = typeof current === "string" ? await fromFile(path, (file) => readFile3(file)) : current;
  const { policy, errors } = loadPolicyBytes(DEFAULT_POLICY, legacy, bytes);
  const result = { policy, errors: path === void 0 ? ["$KITE_HOME"] : errors, rules: policy === RULES.policy ? RULES : { ...RULES, policy } };
  cached = bytes === null && path !== void 0 ? void 0 : { key, result };
  return result;
}

// src/retention.ts
import { createHash } from "node:crypto";
var DAY_MS = 864e5;
var RETENTION_MS = 60 * DAY_MS;
var threadFolder = (session) => "thread-" + createHash("sha256").update(session).digest("hex");

// src/alerts.ts
var sessionDir = (base, session) => join6(base, threadFolder(session));
async function hooksSeen(pluginData2, threadId) {
  if (!pluginData2 || !isAbsolute2(pluginData2) || !threadId) return false;
  try {
    return (await lstat2(sessionDir(pluginData2, threadId))).isDirectory();
  } catch {
    return false;
  }
}
function runtimeEnv() {
  const home2 = homedir();
  return {
    pluginData: process.env.PLUGIN_DATA,
    pluginRoot: process.env.PLUGIN_ROOT || fileURLToPath2(new URL("../", import.meta.url)),
    codexHome: process.env.CODEX_HOME || join6(home2, ".codex"),
    home: home2,
    policyFile: policyPath(process.env, home2)
  };
}

// src/pane.ts
import { createHash as createHash2 } from "node:crypto";

// ../kite/hooks/ui/pictograms.ts
var palette = {
  light: {
    ground: "#FFFFFF",
    ink: "#111111",
    red: "#E4002B",
    onRed: "#FFFFFF",
    grey: "#8A8A8A",
    greyText: "#8E8E8E",
    shelf: "#E6E6E6",
    slot: "#ABABAB"
  },
  dark: {
    ground: "#191919",
    ink: "#F3F1EC",
    // One red in both modes, the same as the host's red words beside it.
    red: "#E4002B",
    onRed: "#FFFFFF",
    grey: "#6B6964",
    greyText: "#96938C",
    shelf: "#3B3A37",
    slot: "#575652"
  }
};

// ../kite/hooks/ui/draw.ts
var TOKENS2 = [
  ["ground", "g"],
  ["ink", "i"],
  ["red", "r"],
  ["onRed", "o"],
  ["grey", "y"],
  ["greyText", "t"],
  ["shelf", "s"],
  ["slot", "l"]
];
function varsOf(theme) {
  return TOKENS2.map(([name2, token]) => `--k${token}:${palette[theme][name2]}`).join(";");
}
var AUTO_STYLE = `svg{${varsOf("light")}}@media (prefers-color-scheme:dark){svg{${varsOf("dark")}}}`;
var SOURCE_ORDER = ["calendar", "mail", "meetings", "chat", "docs", "memory", "shared", "keys", "files", "photos", "screen", "contacts", "browser", "other"];
var SLOT_KIND = {
  calendar: "event",
  mail: "mail",
  meetings: "recording",
  chat: "chat",
  docs: "doc",
  memory: "note",
  shared: "note",
  keys: "key",
  files: "folder",
  photos: "image",
  screen: "screen",
  contacts: "contact",
  browser: "screen",
  other: "doc"
};
var LOCAL_SOURCES = ["memory", "keys", "files"];
var DEPTH_RANK2 = { full: 4, excerpt: 3, subject: 2, unknown: 2, name: 1 };
var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
var pad2 = (v) => String(v).padStart(2, "0");
function hhmm(d) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function isMidnight(d) {
  return d.getHours() === 0 && d.getMinutes() === 0;
}
function seedOf(id) {
  let h = 7;
  for (let i = 0; i < id.length; i++) h = Math.imul(h, 31) + id.charCodeAt(i) >>> 0;
  return h % 97 + 1;
}
var PERSON = /passport|photo ?id|driver'?s? ?licen[cs]e|licen[cs]e|portrait|selfie|headshot|\bface\b|\bid ?card|身份证|护照|驾照|证件|头像|自拍/i;
function drawDepth(depth) {
  return depth === "unknown" ? "subject" : depth;
}
var NOUNS = {
  event: "events",
  mail: "threads",
  recording: "meetings",
  doc: "files",
  image: "images",
  note: "notes",
  key: "keys",
  chat: "chats",
  contact: "contacts",
  screen: "screens",
  folder: "files"
};
function nounOf(kind, source, level) {
  const noun = source === "docs" && (kind === "doc" || kind === "folder") ? "documents" : NOUNS[kind];
  return level === "private" ? `private ${noun}` : noun;
}
function layersFor(count) {
  return count <= 1 ? 1 : count <= 5 ? 2 : count <= 20 ? 3 : count <= 80 ? 4 : 5;
}
function single(item) {
  const kind = item.kind;
  const isStack = item.isStack === true;
  const count = isStack ? Math.max(1, item.count ?? 1) : 1;
  const noun = nounOf(kind, item.source);
  const out = {
    id: item.id,
    members: [item.id],
    kind,
    level: item.level,
    depth: drawDepth(item.depth),
    layers: isStack ? Math.max(2, layersFor(count)) : 1,
    count,
    isStack,
    title: isStack ? `${count} ${noun}` : item.title !== "" ? item.title : kind,
    seed: seedOf(item.id),
    span: kind === "key" || kind === "recording" && (item.minutes ?? 0) > 45 ? 2 : 1
  };
  if (isStack) out.noun = noun;
  if (item.level === "high") {
    const word = reasonWord(item);
    if (word !== void 0) out.word = word;
  }
  if (isHeldNote(item)) out.isHeld = true;
  if (kind === "event" && item.when !== void 0) {
    const d = new Date(item.when);
    out.text = isMidnight(d) ? { top: (DAYS[d.getDay()] ?? "").toUpperCase(), main: String(d.getDate()) } : { top: (DAYS[d.getDay()] ?? "").toUpperCase(), main: hhmm(d) };
  }
  if (kind === "image") out.subject = item.reason === "identity" || PERSON.test(item.title) ? "person" : "scene";
  return out;
}
function commonest2(values) {
  const tally = /* @__PURE__ */ new Map();
  let best;
  let most = 0;
  for (const v of values) {
    const c = (tally.get(v) ?? 0) + 1;
    tally.set(v, c);
    if (c > most) {
      most = c;
      best = v;
    }
  }
  return best;
}
function stackOf2(members, source, asFolder) {
  const first = members[0];
  const count = members.reduce((a, item) => a + (item.isStack === true ? Math.max(1, item.count ?? 1) : 1), 0);
  const level = members.reduce((a, item) => LEVEL_RANK[item.level] > LEVEL_RANK[a] ? item.level : a, "ordinary");
  const kind = asFolder ? "folder" : commonest2(members.map((item) => item.kind)) ?? first.kind;
  const depth = commonest2(members.map((item) => item.depth)) ?? first.depth;
  const noun = nounOf(kind, source);
  const out = {
    id: first.id,
    members: members.map((item) => item.id),
    kind,
    level,
    depth: drawDepth(depth),
    layers: Math.max(2, layersFor(count)),
    count,
    isStack: true,
    title: `${count} ${noun}`,
    noun,
    seed: seedOf(first.id),
    span: kind === "key" ? 2 : 1
  };
  if (level === "high") {
    const word = commonest2(members.map((item) => reasonWord(item)).filter((w) => w !== void 0));
    if (word !== void 0) out.word = word;
  }
  return out;
}
function byRowOrder(a, b) {
  return LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || Number(a.isStack === true) - Number(b.isStack === true) || DEPTH_RANK2[b.depth] - DEPTH_RANK2[a.depth] || (a.when ?? Infinity) - (b.when ?? Infinity) || (a.at ?? 0) - (b.at ?? 0) || byId(a.id, b.id);
}
var slotsOf = (items) => items.reduce((a, item) => a + item.span, 0);
var ROW_SLOTS = 8;
function aggregate(items, source, maxSlots = ROW_SLOTS) {
  const sorted2 = [...items].sort(byRowOrder);
  const singles = sorted2.map((item) => single(item));
  if (sorted2.length <= maxSlots && slotsOf(singles) <= maxSlots) return singles;
  const highs = sorted2.filter((item) => item.level === "high");
  const highCap = Math.max(1, Math.floor(maxSlots * 4 / ROW_SLOTS));
  const keepHigh = highs.slice(0, highCap);
  const restHigh = highs.slice(highCap);
  const deep = sorted2.filter((item) => item.level === "private" && item.isStack !== true && (item.depth === "full" || item.depth === "excerpt"));
  const keepDeep = deep.slice(0, Math.floor(maxSlots * 3 / ROW_SLOTS));
  const build = () => {
    const held = /* @__PURE__ */ new Set([...keepHigh, ...keepDeep]);
    const rest = sorted2.filter((item) => !held.has(item) && item.level !== "high");
    const named = rest.filter((item) => item.depth === "name");
    const priv = rest.filter((item) => item.depth !== "name" && item.level === "private");
    const ord = rest.filter((item) => item.depth !== "name" && item.level === "ordinary");
    const group = (members, asFolder = false) => members.length === 0 ? [] : members.length === 1 && members[0]?.isStack !== true && !asFolder ? [single(members[0])] : [stackOf2(members, source, asFolder)];
    return [
      ...keepHigh.map((item) => single(item)),
      ...restHigh.length > 0 ? [stackOf2(restHigh, source, false)] : [],
      ...keepDeep.map((item) => single(item)),
      ...group(priv),
      ...group(ord),
      ...group(named, source === "files" && named.length > 1)
    ];
  };
  let out = build();
  while (slotsOf(out) > maxSlots) {
    if (keepDeep.length > 0) keepDeep.pop();
    else if (keepHigh.length > 1) restHigh.unshift(keepHigh.pop());
    else break;
    out = build();
  }
  for (const item of sorted2) {
    if (keepHigh.includes(item) || keepDeep.includes(item)) continue;
    const isHigh = item.level === "high";
    if (isHigh) {
      restHigh.splice(restHigh.indexOf(item), 1);
      keepHigh.push(item);
    } else keepDeep.push(item);
    const rebuilt = build();
    if (slotsOf(rebuilt) > maxSlots) {
      if (isHigh) {
        keepHigh.pop();
        restHigh.unshift(item);
      } else keepDeep.pop();
      break;
    }
    out = rebuilt;
  }
  return out;
}
function memberOrigin(items) {
  const first = items[0]?.origin;
  const origin = first && items.every((item) => item.origin?.label === first.label && item.origin.folder === first.folder) ? first : void 0;
  const loadedAtStart = items.length > 0 && items.every((item) => item.loadedAtStart || item.connector === "Context");
  const agent = items[0]?.importedFrom;
  return { origin, loadedAtStart, ...agent !== void 0 && items.every((item) => item.importedFrom === agent) ? { importedFrom: agent } : {} };
}
function headingOrigin(source, items) {
  const leaves = items.flatMap((item) => item.members ?? [item]);
  if (source === "files" && leaves.every((item) => item.origin?.label === "yours" || item.origin?.label === "your instructions")) return { origin: "yours" };
  const { origin } = memberOrigin(leaves);
  if (origin?.label === "yours" && origin.folder) return { origin: origin.folder, isOriginFolder: true };
  return origin ? { origin: origin.label } : {};
}
function lineOf(item, isFirst, byId2, heading) {
  const name2 = item.isStack && item.noun !== void 0 ? `${item.count}${isFirst ? "" : " more"} ${item.noun}` : item.title;
  const owners = item.members.map((id2) => byId2.get(id2));
  const leaves = owners.flatMap((owner) => owner.members ?? [owner]);
  const members = leaves.map((member) => member.id);
  const id = item.isStack ? `stack:${item.id}` : item.id;
  const line = { id, members, kind: item.kind, level: item.level, depth: item.depth, layers: item.isStack ? 2 : 1, count: item.count, isStack: item.isStack, name: name2 };
  const places = owners.flatMap((owner) => owner.destinations ?? []);
  const tag = tagOf(item, places);
  if (tag !== void 0) {
    line.tag = tag;
    if (places.length > 0) line.isSent = true;
  } else {
    const { origin, loadedAtStart, importedFrom } = memberOrigin(leaves);
    if (importedFrom !== void 0) {
      line.origin = provenanceWords({ importedFrom }).join(", ");
      return line;
    }
    if (item.isStack && !origin) return line;
    const folder = origin?.label === "yours" ? origin.folder : void 0;
    const base = folder ?? origin?.label;
    const words2 = [base !== heading ? base : void 0, ...provenanceWords({ loadedAtStart })];
    const label = words2.filter(Boolean).join(", ");
    if (label) line.origin = label;
    if (folder && folder !== heading) line.isOriginFolder = true;
  }
  return line;
}
function tagOf(item, places = []) {
  const sorted2 = newestDestinations(places);
  if (sorted2[0]) return { word: sorted2[0].name, ...sorted2.length > 1 ? { more: sorted2.length - 1 } : {} };
  if (item.isHeld) return { word: "Held", isHeld: true };
  return item.level === "high" && item.word !== void 0 ? { word: item.word } : void 0;
}
function deliveryOf(view, count) {
  const byName = /* @__PURE__ */ new Map();
  for (const place of newestDestinations(view.outbound)) byName.set(place.name, { ...place, count: 0 });
  for (const item of view.sources.flatMap((source) => source.items)) {
    for (const place of newestDestinations(item.destinations ?? [])) {
      const tally = byName.get(place.name);
      const count2 = place.count ?? 1;
      if (tally === void 0) byName.set(place.name, { ...place, count: count2 });
      else {
        tally.count += count2;
        tally.at = Math.max(tally.at, place.at);
      }
    }
  }
  const places = [...byName.values()].sort((a, b) => b.at - a.at);
  return { provider: view.provider, count, places: places.map(({ name: name2, count: count2 }) => ({ name: name2, count: count2 })) };
}
function paneModel(view) {
  if (view.status === "loading") return { state: "loading", groups: [], reach: [] };
  if (view.counts.items === 0) {
    const reach = /* @__PURE__ */ new Set([...view.untouchedSources.map((c) => c.source), ...LOCAL_SOURCES]);
    return { state: "start", groups: [], reach: SOURCE_ORDER.filter((source) => reach.has(source)), ...view.outbound.length ? { delivery: deliveryOf(view, 0) } : {} };
  }
  const bySource = new Map(view.sources.map((s) => [s.source, s.items]));
  const groups = [];
  const sources = [];
  for (const source of SOURCE_ORDER) {
    const items2 = bySource.get(source);
    if (items2 === void 0 || items2.length === 0) continue;
    const drawn = aggregate(items2, source);
    const byId2 = new Map(items2.map((item) => [item.id, item]));
    const heading = headingOrigin(source, items2);
    const lines2 = drawn.map((one, i) => lineOf(one, i === 0, byId2, heading.origin));
    if (source !== "keys") toldApart(lines2, new Map(items2.map((item) => [item.id, item.ref])));
    const group = { source, name: SOURCE_NAMES[source], count: drawn.reduce((a, one) => a + one.count, 0), ...heading, lines: lines2 };
    groups.push(group);
    sources.push(routeSourceOf(group, items2));
  }
  const count = groups.reduce((total, group) => total + group.count, 0);
  const delivery = deliveryOf(view, count);
  const items = view.sources.flatMap((source) => source.items);
  return {
    state: "list",
    groups,
    reach: [],
    delivery,
    stats: { sent: items.reduce((a, item) => a + sentCount(item), 0), high: items.reduce((a, item) => a + highCount(item), 0), taken: count },
    route: routeOf(delivery.provider, count, sources, delivery.places),
    risk: riskLines(groups)
  };
}
function sentCount(item) {
  const places = item.destinations ?? [];
  if (places.length === 0) return 0;
  if (item.isStack !== true) return 1;
  const members = (item.members ?? []).filter((member) => (member.destinations ?? []).length > 0).length;
  return Math.max(1, members, ...places.map((place) => place.count ?? 1));
}
function highCount(item) {
  if (item.level !== "high") return 0;
  return item.isStack === true ? Math.max(1, item.count ?? 1) : 1;
}
function routeSourceOf(group, items) {
  const top = group.lines.reduce((a, line) => LEVEL_RANK[line.level] > LEVEL_RANK[a.level] ? line : a, group.lines[0]);
  const places = /* @__PURE__ */ new Set();
  for (const item of items) for (const one of [item, ...item.members ?? []]) for (const place of one.destinations ?? []) places.add(place.name);
  return {
    source: group.source,
    name: group.name,
    count: group.count,
    chip: { kind: SLOT_KIND[group.source] ?? top.kind, level: top.level, depth: top.depth, layers: group.count > 1 ? 2 : 1 },
    isInk: group.lines.some((line) => line.level !== "ordinary"),
    places: [...places]
  };
}
function routeOf(provider, taken, sources, places) {
  const others = places.filter((place) => place.name !== provider);
  const reds = others.filter((place) => place.count > 0);
  const idle = others.filter((place) => !(place.count > 0)).map((place) => place.name);
  const total = Math.max(sources.length, 1 + reds.length);
  const rows = Array.from({ length: total }, (_, i) => sources[i] !== void 0 ? { source: sources[i] } : {});
  const middle = Math.floor((total - 1) / 2);
  rows[middle].place = { name: provider, count: taken, tone: "ink" };
  const rowOf = /* @__PURE__ */ new Map();
  const isFree = (row) => row >= 0 && row < total && rows[row].place === void 0;
  for (const place of reds) {
    const from = Math.max(0, sources.findIndex((source) => source.places.includes(place.name)));
    let at = from;
    for (let d = 0; !isFree(at) && d < total; d++) at = isFree(from - d - 1) ? from - d - 1 : from + d + 1;
    rows[at].place = { name: place.name, count: place.count, tone: "red" };
    rowOf.set(place.name, at);
  }
  const lines2 = [];
  sources.forEach((_, i) => lines2.push({ from: i, to: middle, isRed: false }));
  sources.forEach((source, i) => {
    for (const name2 of source.places) {
      const to = rowOf.get(name2);
      if (to !== void 0) lines2.push({ from: i, to, isRed: true });
    }
  });
  return { rows, lines: lines2, idle };
}
function riskLines(groups) {
  const all = groups.flatMap((group) => group.lines);
  return [...all.filter((line) => line.isSent === true), ...all.filter((line) => line.isSent !== true && line.level === "high")];
}
function whereOf2(ref, up) {
  if (ref === void 0 || ref === "") return void 0;
  const project = /\/\.claude\/projects\/([^/]+)\/memory\//.exec(ref)?.[1];
  if (project !== void 0) {
    const key = project.replace(/^-(?:Users|home)-[^-]+-/, "").replace(/^-+/, "");
    if (key === "") return void 0;
    return { label: key.length > 24 ? `\u2026${key.slice(-23)}` : key, isTail: true };
  }
  const path = ref.replace(/#.*$/, "");
  if (!path.startsWith("/") && !path.startsWith("~")) return void 0;
  const dirs = path.replace(/\/+$/, "").split("/").slice(0, -1).filter((part) => part !== "" && part !== "~");
  if (dirs.length === 0) return void 0;
  return { label: dirs.slice(-Math.min(up, dirs.length)).join("/"), isTail: false };
}
function toldApart(lines2, refOf) {
  const byName = /* @__PURE__ */ new Map();
  for (const line of lines2) {
    if (line.isStack) continue;
    byName.set(line.name, [...byName.get(line.name) ?? [], line]);
  }
  for (const same of byName.values()) {
    if (same.length < 2 || same.every((line) => line.origin) && new Set(same.map((line) => line.origin)).size === same.length) continue;
    for (let up = 1; up <= 3; up++) {
      const labels = same.map((line) => whereOf2(refOf.get(line.id), up));
      if (labels.some((label) => label === void 0)) break;
      if (new Set(labels.map((label) => label.label)).size === labels.length) {
        same.forEach((line, i) => {
          line.where = labels[i].label;
          if (labels[i].isTail) line.isWhereTail = true;
        });
        break;
      }
    }
  }
}

// ../kite/hooks/ui/request.ts
var RECORD_NOUN = {
  event: "an event",
  mail: "a mail thread",
  recording: "a meeting",
  chat: "a chat",
  contact: "a contact",
  note: "a note",
  image: "an image",
  doc: "a document"
};
function clipped2(text2, limit) {
  return text2.length <= limit ? text2 : text2.slice(0, limit - 1) + "\u2026";
}
function humanWords(value, rules) {
  if (typeof value !== "string") return void 0;
  const text2 = value.replace(/\s+/g, " ").trim();
  if (!text2 || /[/\\`]|mcp__|__[\w-]+__|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|(?:\$\(|&&|\|\||\s\|\s)/i.test(text2)) return void 0;
  if (/^(?:cat|cd|ls|rg|grep|sed|awk|curl|git|sh|bash|python3?|node|printf)\s/.test(text2) || /(?:^|\s)--?[a-z]+(?:=|\s|$)/i.test(text2)) return void 0;
  return clipped2(formatDates(maskSecrets(text2, rules)), 160);
}
function shellSearch(command, rules) {
  let reason;
  parseCommand(command, "/", "/", rules, (step) => {
    const spec = rules.readCommands[step.name];
    if (reason || spec?.kind !== "search") return;
    const { flags, pos } = positionals(step.args, spec.valueFlags);
    if (flags.some((flag2) => spec.noScriptFlags?.includes(flag2))) return;
    const explicit = flagValues(step.args, ["-e", "--regexp"], spec.valueFlags)[0];
    const raw = explicit ?? (flags.some((flag2) => spec.scriptFlags?.includes(flag2)) ? void 0 : pos[0]?.v);
    const term = raw && !/[\u0000-\u0002]/.test(raw) ? humanWords(raw, rules) : void 0;
    reason = term ? 'Searched files for "' + term + '"' : "Searched files";
  });
  return reason;
}
function whyOf(item, input, rules) {
  const tool = item.tool ?? item.connector ?? "";
  const shell = /^(Bash|PowerShell|Monitor)$/.test(tool);
  if (shell || tool === "Task" || tool === "Agent") {
    const words2 = humanWords(input?.description, rules);
    if (words2 && input?.description !== input?.command) return words2;
  }
  const split2 = splitMcp(tool);
  const query = humanWords(input?.query ?? input?.search_query ?? input?.searchQuery ?? input?.q ?? (tool === "Grep" ? input?.pattern : void 0), rules);
  const term = query ? ' for "' + query + '"' : "";
  if (tool === "Context") return item.origin?.label === "your instructions" ? "Loaded your instructions" : "Loaded a memory note";
  if (tool === "WebFetch" || item.source === "docs" && /fetch/i.test(split2?.name ?? "")) return "Fetched a web page";
  if (tool === "WebSearch") return "Searched the web" + term;
  if (item.source === "screen") return "Captured the screen";
  if (split2) {
    const source = detailSource(item);
    if (query || /(?:^|[_-])(?:search|list|query|find|lookup|browse)(?:$|[_-])/i.test(split2.name)) return "Searched " + source + term;
    if (/transcript/i.test(split2.name)) return "Opened a transcript";
    return "Opened " + (RECORD_NOUN[item.kind] ?? "a record");
  }
  if (tool === "Bash" && typeof input?.command === "string") {
    const reason = shellSearch(input.command, rules ?? RULES);
    if (reason) return reason;
  }
  if (tool === "Grep") return "Searched files" + term;
  if (tool === "Glob" || tool === "LS" || item.depth === "name") return "Listed a folder";
  if (tool === "Task" || tool === "Agent") return "Ran a task";
  return item.kind === "note" ? "Opened a memory note" : "Opened a file";
}

// src/pane.ts
function displayId(id) {
  return createHash2("sha256").update(id).digest("base64url").slice(0, 24);
}
function paneView(task, availability, providerItems, selected, mask = maskSecrets) {
  const masked = (text2) => text2 === void 0 ? void 0 : mask(text2);
  const displayLine = (line) => ({
    ...line,
    id: displayId(line.id),
    members: line.members.map(displayId),
    name: mask(line.name),
    where: masked(line.where),
    origin: masked(line.origin),
    tag: line.tag && { ...line.tag, word: mask(line.tag.word) }
  });
  const model = paneModel(task);
  const provider = mask(task.provider);
  const cards = [];
  const providerCounts = /* @__PURE__ */ new Map();
  for (const source of task.sources) {
    for (const item of source.items) {
      const members = unfoldItems([item]);
      const allReached = providerItems === void 0 || providerItems.has(memoryKey(item));
      for (const member of members) {
        const reachedProvider = allReached || providerItems.has(memoryKey(member));
        if (reachedProvider) providerCounts.set(source.source, (providerCounts.get(source.source) ?? 0) + (member.isStack ? member.count ?? 1 : 1));
        const { id, title, source: store, kind, level, depth, when, reason, destinations: destinations2, isStack, count } = member;
        const detail = itemDetail(member, void 0);
        const key = displayId(id);
        const found = kind !== "key" && store !== "keys" ? selected?.lookup(member) : void 0;
        const preview = selected?.id === key ? found : void 0;
        cards.push({
          item: {
            id: key,
            title: mask(title),
            source: store,
            kind,
            level,
            depth,
            when,
            reason: masked(reason),
            isStack,
            count,
            destinations: newestDestinations(destinations2 ?? []).map((place) => ({ name: mask(place.name), at: place.at }))
          },
          location: mask(detail.location ?? detailSource(member)),
          word: masked(reasonWord(member)),
          caption: masked(detail.caption),
          why: mask(whyOf(member)),
          reachedProvider,
          ...preview ? { preview: {
            fields: preview.fields.map((field) => ({ name: mask(field.name), value: mask(field.value) })),
            text: masked(preview.text),
            caption: masked(preview.caption),
            location: masked(preview.location),
            moreFields: preview.moreFields,
            messageCount: masked(preview.messageCount)
          } } : found ? { previewable: true } : {}
        });
      }
    }
  }
  model.groups = model.groups.map((group) => ({ ...group, origin: masked(group.origin), lines: group.lines.map(displayLine) }));
  if (model.risk) model.risk = riskLines(model.groups);
  const reached = Array.from(providerCounts.values()).reduce((sum, n) => sum + n, 0);
  if (model.delivery) model.delivery = { provider, count: reached, places: model.delivery.places.map((place) => ({ ...place, name: mask(place.name) })) };
  if (model.route) {
    const route = model.route;
    route.lines = route.lines.filter((line) => line.isRed || providerCounts.has(route.rows[line.from].source.source));
    for (const row of route.rows) {
      if (row.source) row.source.places = row.source.places.map((place) => mask(place));
      if (row.place?.tone === "ink") row.place.count = reached;
      if (row.place) row.place.name = mask(row.place.name);
    }
    route.idle = route.idle.map((name2) => mask(name2));
  }
  return { title: taskTitleOf(mask(task.title)) ?? "", provider, availability: masked(availability), model, cards };
}

// src/claude.ts
import { execFile as execFile2 } from "node:child_process";
import { readFile as readFile5, stat as stat3 } from "node:fs/promises";
import { isAbsolute as isAbsolute3, join as join7 } from "node:path";
var ERRORS = [
  "Claude Code did not open. Install Claude Code and try again.",
  "Codex did not find this session. Check the conversation and try again.",
  "Codex is not installed. Install the Codex app or CLI and try again.",
  "Codex timed out. Try again.",
  "Codex did not answer. Try again."
];
var RUN_MS = 6e4;
var LOOK_MS = 5e3;
var OPENED = "Opened in Claude Code";
var OPENING = "Opening Claude Code";
function runnableKite(kite2, windows = process.platform === "win32") {
  return windows ? isWindowsExecutable(kite2, "native") : isAbsolute3(kite2);
}
async function kiteCommand(folder) {
  if (folder === void 0) return void 0;
  try {
    const json = JSON.parse(await readFile5(join7(folder, "kite.json"), "utf8"));
    const kite2 = isRecord3(json) ? json.kite : void 0;
    if (typeof kite2 !== "string" || !runnableKite(kite2)) return void 0;
    return (await stat3(kite2)).isFile() ? kite2 : void 0;
  } catch {
    return void 0;
  }
}
var KiteCommand = class {
  constructor(folder) {
    this.folder = folder;
  }
  folder;
  value;
  lookedAt = 0;
  read(now = Date.now()) {
    if (this.value === void 0 || now - this.lookedAt >= LOOK_MS) {
      this.lookedAt = now;
      this.value = kiteCommand(this.folder);
    }
    return this.value;
  }
};
function claudeEnd(exitCode, stdout, stderr) {
  if (exitCode === 0) {
    try {
      const out = JSON.parse(stdout);
      if (isRecord3(out) && out.opened === true) return { state: "done", text: OPENED };
    } catch {
    }
    return { state: "error", text: ERRORS[0] };
  }
  const said = stderr.trim().replace(/^kite: /, "");
  return { state: "error", text: ERRORS.find((message) => message === said) ?? ERRORS.at(-1) };
}
function openInClaude(kite2, thread) {
  return new Promise((resolve2) => {
    execFile2(kite2, ["handoff", "to-claude", thread, "--json"], { timeout: RUN_MS, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      resolve2(claudeEnd(code, stdout, stderr));
    });
  });
}

// src/trust.ts
import { createHash as createHash3 } from "node:crypto";
import { readFile as readFile6, stat as stat4 } from "node:fs/promises";
import { join as join8 } from "node:path";
var OWN_HOOK = /^(kite@[^:]+):hooks\/hooks\.json:([a-z_]+:\d+:\d+)$/;
var ALERT_EVENTS = { PreToolUse: "pre_tool_use", PostToolUse: "post_tool_use" };
var canonical = (value) => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
function declarationHash(event, group, handler, windows = process.platform === "win32") {
  const command = windows && typeof handler.commandWindows === "string" ? handler.commandWindows : handler.command;
  const identity = {
    event_name: event,
    ...typeof group.matcher === "string" ? { matcher: group.matcher } : {},
    hooks: [{
      type: "command",
      command,
      timeout: Math.max(1, typeof handler.timeout === "number" ? handler.timeout : 600),
      async: handler.async === true,
      ...typeof handler.statusMessage === "string" ? { statusMessage: handler.statusMessage } : {}
    }]
  };
  return "sha256:" + createHash3("sha256").update(JSON.stringify(canonical(identity))).digest("hex");
}
function alertHooks(declared) {
  const hooks = record(record(declared).hooks);
  const expected = /* @__PURE__ */ new Map();
  for (const [event, label] of Object.entries(ALERT_EVENTS)) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    groups.forEach((group, g) => {
      const handlers = record(group).hooks;
      if (Array.isArray(handlers)) handlers.forEach((handler, h) => expected.set(`${label}:${g}:${h}`, declarationHash(label, record(group), record(handler))));
    });
  }
  return expected;
}
function alertHooksTrusted(config, expected) {
  const trusted = /* @__PURE__ */ new Map();
  for (const [key, value] of Object.entries(record(record(config.hooks).state))) {
    const [, plugin, hook] = OWN_HOOK.exec(key) ?? [];
    const entry = record(value);
    if (plugin !== void 0 && hook !== void 0 && entry.trusted_hash === expected.get(hook) && entry.enabled !== false) {
      trusted.set(plugin, (trusted.get(plugin) ?? /* @__PURE__ */ new Set()).add(hook));
    }
  }
  return expected.size > 0 && [...trusted.values()].some((hooks) => [...expected.keys()].every((hook) => hooks.has(hook)));
}
var HooksTrust = class {
  constructor(codexHome2, hooksFile) {
    this.codexHome = codexHome2;
    this.hooksFile = hooksFile;
  }
  codexHome;
  hooksFile;
  stamp;
  expected;
  value = { trusted: false, changedAt: Date.now() };
  // Only a change after a successful read says when trust began or ended.
  looked = false;
  async read() {
    const path = join8(this.codexHome, "config.toml");
    const info = await stat4(path).catch(() => void 0);
    const stamp = info?.isFile() ? `${info.ino}/${info.size}/${info.mtimeMs}` : "";
    if (stamp === this.stamp) return this.value;
    this.stamp = stamp;
    this.expected ??= readFile6(this.hooksFile, "utf8").then((text2) => alertHooks(JSON.parse(text2)), () => /* @__PURE__ */ new Map());
    let trusted = false;
    if (info?.isFile()) {
      try {
        trusted = alertHooksTrusted(parse(await readFile6(path, "utf8")), await this.expected);
      } catch {
        return this.value;
      }
    }
    if (!this.looked) this.value = { trusted, changedAt: Date.now() };
    else if (trusted !== this.value.trusted) this.value = { trusted, changedAt: info?.mtimeMs ?? Date.now() };
    this.looked = true;
    return this.value;
  }
};

// src/server.ts
var uri = "ui://kite/pane.html";
var mimeType = "text/html;profile=mcp-app";
var resource = { name: "KITE Memory Console", uri, mimeType };
var inputSchema = { type: "object", properties: {}, additionalProperties: false };
var pollSchema = { ...inputSchema, properties: { selected: { type: "string", pattern: "^[A-Za-z0-9_-]{24}$" } } };
var annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
var tools = [
  {
    name: "kite_open",
    title: "KITE Memory Console",
    description: "Open the memory console for this thread.",
    inputSchema,
    annotations,
    _meta: { "openai/ui": { entrypoints: [{ type: "thread" }] }, ui: { resourceUri: uri } }
  },
  {
    name: "kite_poll",
    title: "Refresh the memory console",
    description: "Read the current view for the open pane.",
    inputSchema: pollSchema,
    annotations,
    _meta: { ui: { visibility: ["app"] } }
  },
  {
    // Only the pane can call it: a person's press, never the model.
    name: "kite_continue_in_claude",
    title: "Continue in Claude Code",
    description: "Open Claude Code ready to continue this thread.",
    inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ["app"] } }
  }
];
var ProtocolError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
  code;
};
var tail;
var name;
var html;
var env = runtimeEnv();
var { home, codexHome, policyFile } = env;
var pluginData = env.pluginData || join9(codexHome, "plugins", "data", "kite-memoket");
var kite = new KiteCommand(kiteHome(process.env, home));
var trust = new HooksTrust(codexHome, join9(env.pluginRoot, "hooks", "hooks.json"));
var invalid = () => new ProtocolError(-32602, "Invalid parameters");
var HOOKS_OFF = "Turn on KITE's hooks in Codex settings to get alerts";
var HOOKS_GRACE_MS = 1e4;
var READ_WAIT_MS = 300;
var READING = "Reading this conversation";
var READ_SLICES = 64;
var STALLED_MS = 5e3;
var reading;
var readFailed = false;
var claudeLine;
var shown2;
function readHistory(rules) {
  reading ??= (async () => {
    try {
      for (let slice = 0; slice < READ_SLICES; slice++) {
        if (!await tail.refresh(rules) || !tail.catchingUp) break;
      }
      readFailed = false;
    } catch {
      readFailed = true;
    } finally {
      reading = void 0;
    }
  })();
  return reading;
}
function within(run2, ms) {
  return new Promise((resolve2) => {
    const timer = setTimeout(() => resolve2(false), ms);
    void run2.then(() => {
      clearTimeout(timer);
      resolve2(true);
    });
  });
}
function carriedNote(view) {
  const carried2 = view.sources.flatMap((source) => source.items).filter((item) => item.importedFrom !== void 0);
  const from = carried2[0]?.importedFrom;
  if (from === void 0) return void 0;
  return `${carried2.length} came with this conversation from ${from}`;
}
async function hooksOff(audit, thread) {
  const now = Date.now();
  const { trusted, changedAt } = await trust.read();
  if (audit.ownTurnAt === void 0 || now - audit.ownTurnAt < HOOKS_GRACE_MS) return false;
  const last = audit.lastOwnTurnAt ?? audit.ownTurnAt;
  if (now - last >= RETENTION_MS || await hooksSeen(pluginData, thread)) return false;
  if (!trusted) return true;
  return last >= changedAt && now - last >= HOOKS_GRACE_MS;
}
function continueInClaude(command, thread) {
  if (claudeLine?.state === "running") return;
  claudeLine = { state: "running", text: OPENING };
  void openInClaude(command, thread).then((line) => {
    claudeLine = line;
  });
}
var NAME_MAX = 160;
function nameLine(text2) {
  const line = text2.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  return line.length > NAME_MAX ? line.slice(0, NAME_MAX - 1) + "\u2026" : line;
}
function loading(status) {
  const task = taskView({ sessionId: "", items: [], provider: "Model provider", status: "loading" });
  return { content: [], _meta: { view: paneView(task, status) } };
}
function answer(pane, command) {
  return { content: [], _meta: { view: command === void 0 ? pane : { ...pane, claude: claudeLine ?? {} } } };
}
async function handle(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: typeof params.protocolVersion === "string" && ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"].includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "kite", version }
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools };
    case "resources/list":
      return { resources: [resource] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    case "resources/read":
      if (params.uri !== uri) throw invalid();
      html ??= await readFile7(new URL("./pane.html", import.meta.url), "utf8");
      return { contents: [{ uri, mimeType, text: html, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } } }] };
    case "tools/call": {
      if (!tools.some((tool) => tool.name === params.name)) throw invalid();
      const args = params.arguments ?? {};
      if (!isRecord3(args) || Object.keys(args).some((key) => params.name !== "kite_poll" || key !== "selected")) throw invalid();
      const selected = args.selected;
      if (selected !== void 0 && (typeof selected !== "string" || !/^[A-Za-z0-9_-]{24}$/.test(selected))) throw invalid();
      const id = isRecord3(params._meta) ? params._meta.threadId : void 0;
      if (id !== void 0) {
        if (typeof id !== "string" || !threadIdPattern.test(id) || tail && tail.thread !== id) throw invalid();
        tail ??= new ThreadTail(id, codexHome, home);
        name ??= new ThreadName(codexHome, id);
      }
      if (params.name === "kite_open") return { content: [] };
      if (!tail || !id) return loading("Waiting for the thread");
      const command = await kite.read();
      if (params.name === "kite_continue_in_claude") {
        if (command !== void 0) continueInClaude(command, tail.thread);
        return { content: [] };
      }
      const policy = await readPolicy(policyFile, legacyRulesPath(home));
      const done = await within(readHistory(policy.rules), READ_WAIT_MS);
      if (done && readFailed) return loading("The thread history could not be read");
      const kept = shown2?.generation === tail.generation ? shown2.pane : void 0;
      if (!done || tail.catchingUp && tail.stalledMs < STALLED_MS) return kept ? answer(kept, command) : loading(READING);
      const audit = tail.audit;
      if (!audit.hasMeta) return loading("Waiting for local thread history");
      const view = audit.ledger.view(audit.provider, policy.rules);
      const status = policyNote(policy) ?? (await hooksOff(audit, tail.thread) ? HOOKS_OFF : void 0) ?? carriedNote(view);
      const detail = { id: selected, lookup: (item) => audit.detail(item) };
      const named = await name?.read().catch(() => void 0);
      const mask = audit.labels(named ? [named] : []);
      view.title = audit.title || (audit.importedHistory ? "Conversation from Claude Code" : "");
      const pane = paneView(view, status, audit.providerItems, detail, mask);
      if (named) pane.title = nameLine(mask(named));
      shown2 = { pane, generation: tail.generation };
      return answer(pane, command);
    }
    default:
      throw new ProtocolError(-32601, "Method not found");
  }
}
var lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let id = null;
  try {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      throw new ProtocolError(-32700, "Parse error");
    }
    if (!isRecord3(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") throw new ProtocolError(-32600, "Invalid request");
    if (request.id === void 0) continue;
    if (typeof request.id !== "number" && typeof request.id !== "string") throw new ProtocolError(-32600, "Invalid request");
    id = request.id;
    const result = await handle(request.method, isRecord3(request.params) ? request.params : {});
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  } catch (err) {
    const error = err instanceof ProtocolError ? { code: err.code, message: err.message } : { code: -32603, message: "Request could not be completed" };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error }) + "\n");
  }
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
