// src/alerts.ts
import { createHmac, randomBytes } from "node:crypto";
import { link, lstat as lstat2, mkdir, readFile as readFile3, readdir, realpath, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute as isAbsolute3, join as join5, resolve, sep as sep2 } from "node:path";
import { fileURLToPath } from "node:url";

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
    else classes2[name] = { tier: edit.tier, alert: edit.alert ?? false, talkOnly: edit.talkOnly ?? false, words: edit.words, except: edit.except ?? [] };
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
function editClass(previous, { words: words2, except, ...settings }) {
  const out = { ...previous, ...settings };
  if (words2 !== void 0) out.words = edited(previous.words ?? [], words2);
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
var TERM = /^(?!!)\s*\S/;
var TERM_EDIT = /^!?\s*[^\s!]/;
var LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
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
  const read = rule(id, object({ ...conditions, crossing: flag }, { nonempty: true }), ["share", "summary", "ask", "withhold"], "withhold");
  const write = rule(id, object({ ...conditions, forgotten: flag }, { nonempty: true }), ["store", "refuse"], "refuse");
  const edits = list(text(TERM_EDIT));
  const builtIn = object({ tier, alert: flag, talkOnly: flag, words: edits, except: edits }, { nonempty: true });
  const classes2 = Object.fromEntries(Object.keys(base.classes).map((name) => [name, builtIn]));
  classes2.secret = object({ tier: oneOf("never"), alert: flag }, { nonempty: true });
  const custom = object({
    tier,
    alert: flag,
    talkOnly: flag,
    words: list(text(TERM), { least: 1 }),
    except: list(text(TERM))
  }, { required: ["tier", "words"] });
  const check = object({
    $schema: text(),
    extends: oneOf("kite-default@0.1"),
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
var text = (pattern) => scalar((value) => typeof value === "string" && pattern?.test(value) !== false);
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
function object(members, { required = [], nonempty, names: names2, others } = {}) {
  return (value, path, errors) => {
    if (!isRecord(value)) {
      errors.add(path);
      return;
    }
    const keys = Object.keys(value);
    if (required.some((key) => !keys.includes(key)) || nonempty && keys.length === 0) errors.add(path);
    for (const key of keys) {
      const at = `${path}.${key}`;
      if (names2?.test(key) === false) errors.add(at);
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
  "version": "0.1",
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
        "\u79BB\u5A5A\u8BC1"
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
        "\u75C5\u5047"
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
        "\u5DE5\u8D44\u6761"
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
        "\u6536\u636E"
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
        "\u4EF2\u88C1"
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
        "\u79BB\u5A5A"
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
        "id": "kite.read.sensitive",
        "if": {
          "tier": "ask"
        },
        "then": "summary"
      },
      {
        "id": "kite.read.others-words",
        "if": {
          "speaker": "other"
        },
        "then": "summary"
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
function normalizePath(p) {
  const abs = p.startsWith("/");
  const parts = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return (abs ? "/" : "") + parts.join("/") || (abs ? "/" : ".");
}
function resolvePath(p, cwd, home) {
  let s = p.trim();
  if (s === "~") s = home;
  else if (s.startsWith("~/")) s = home + s.slice(1);
  else if (s === "$HOME" || s === "${HOME}") s = home;
  else if (s.startsWith("$HOME/")) s = home + s.slice(5);
  else if (s.startsWith("${HOME}/")) s = home + s.slice(7);
  if (s.startsWith("file://")) s = s.slice(7);
  if (!s.startsWith("/")) s = (cwd.endsWith("/") ? cwd : cwd + "/") + s;
  return normalizePath(s);
}
function displayPath(abs, home) {
  if (!home || home === "/") return abs;
  if (abs === home) return "~";
  if (abs.startsWith(home + "/")) return "~" + abs.slice(home.length);
  return abs;
}
function isUnder(p, dir) {
  if (!dir) return false;
  if (dir === "/") return p.startsWith("/");
  return p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");
}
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
  if (glob.startsWith("~/")) return globToRegExp(home + glob.slice(1)).test(abs);
  if (glob.startsWith("/") || glob.startsWith("**/")) {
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
function flagValues(words2, names2, valueFlags = {}) {
  const out = [];
  for (let i = 0; i < words2.length; i++) {
    const w = words2[i];
    const v = w.v;
    if (w.quoted && !v.startsWith("-")) continue;
    if (v === "--") break;
    if (names2.includes(v)) {
      const next = words2[i + 1];
      if (next) out.push(next.v);
      i++;
      continue;
    }
    if (v.startsWith("--")) {
      for (const n of names2) {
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
      const takes = names2.includes(f) || (valueFlags[f] ?? 0) > 0;
      if (!takes) continue;
      if (names2.includes(f)) {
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
var valueOptions = (names2) => Object.fromEntries(names2.map((name) => [name, 1]));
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
  const names2 = [];
  let execCmd;
  for (let k = 0; k < expr.length; k++) {
    const v = expr[k].v;
    if ((v === "-name" || v === "-iname" || v === "-path" || v === "-ipath") && expr[k + 1]) names2.push(expr[k + 1].v);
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
      for (const n of names2) {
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
function hit(action, category, color, ruleId, target, isPrivate = false, isExternal = false) {
  return { action, category, color, ruleId, target, isPrivate, isExternal };
}
function decision(h, isOutbound = false) {
  return { ...h, isOutbound };
}
function isHomeOrAbove(dir, home) {
  return dir === "/" || dir === home || home.startsWith(dir.endsWith("/") ? dir : dir + "/");
}
function isPersonalRoot(dir, home, rules) {
  const d = dir.replace(/\/+$/, "");
  return (rules.personalFileDirs ?? RULES.personalFileDirs).some((root) => typeof root === "string" && d === `${home.replace(/\/+$/, "")}/${root.replace(/^\/+|\/+$/g, "")}`);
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
    if (typeof r !== "string" || !r.startsWith("/")) return void 0;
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
    return typeof real === "string" && real.startsWith("/") ? real : void 0;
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
  const flagged = mode === "read" || mode === "search";
  if (reads) {
    const rule2 = secretFileRule(abs, home, rules) ?? (mode === "search" ? secretDirRule(abs, home, rules) : void 0);
    if (rule2) return hit(action, "secret", "red", rule2.id, shown2, true, false);
  }
  if (rules.toolResultPaths.some((g) => matchGlob(g, abs, home))) {
    return hit(action, "command_output", "green", "path.tool_results", shown2);
  }
  if (isInstruction(lookup, ctx, rules)) return hit(action, "instructions", "green", "path.instructions", shown2);
  const cwdRepo = ctx.cwdRepo && !isHomeOrAbove(ctx.cwdRepo, home) ? ctx.cwdRepo : void 0;
  if (cwdRepo && isUnder(lookup, cwdRepo)) return hit(action, "project", "green", "path.project", shown2);
  const pi = personalOrInbound(lookup, home, rules);
  if (pi) {
    if (pi.kind === "inbound") return hit(action, "inbound", "yellow", "path.inbound", shown2, false, flagged);
    const external = flagged && rules.alsoExternalKinds.includes(pi.kind);
    return hit(action, "personal", "yellow", `path.personal.${pi.kind}`, shown2, flagged, external);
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
    case "mcp__kite_memory__recall":
    case "mcp__kite_memory__overview":
      return "read";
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
    const name = glob.split("/").pop() ?? glob;
    const rule2 = secretFileRule(path + "/" + name, ctx.home, rules);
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
    const failed = denied || call.isError === true && call.tool !== "Bash" && call.tool !== "PowerShell" && call.tool !== "Monitor";
    const result = typeof call.resultText === "string" ? call.resultText : void 0;
    const resultText = result !== void 0 && result.length > MAX_SCAN ? result.slice(0, MAX_SCAN) : result;
    const outSecrets = resultText ? findSecrets(resultText) : [];
    inputTexts = inputStrings(call.input);
    const inSecrets = inputTexts.flatMap((s) => findSecrets(s));
    let h = d;
    if (failed) {
      h = { ...d, color: "green", ruleId: denied ? "call.denied" : "call.error", isPrivate: false, isExternal: false, isOutbound: false, noResult: true };
    }
    if (outSecrets.length > 0) {
      const ruleId = d.category === "secret" && !failed ? d.ruleId : "secret.material.result";
      h = { ...h, category: "secret", color: "red", ruleId, isPrivate: true };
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
var sorted = /* @__PURE__ */ new WeakMap();
function classesOf(policy) {
  const held = sorted.get(policy);
  if (held !== void 0) return held;
  const names2 = Object.keys(policy.classes).filter((name) => name !== "secret");
  const words2 = [...DEFAULT_ORDER.filter((name) => names2.includes(name)), ...names2.filter((name) => !DEFAULT_ORDER.includes(name))];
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
var compiled = /* @__PURE__ */ new WeakMap();
var compiledLoose = /* @__PURE__ */ new WeakMap();
function escape(text2) {
  return text2.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}
function matcherOf(terms, isLoose) {
  const cache = isLoose ? compiledLoose : compiled;
  const held = cache.get(terms);
  if (held !== void 0) return held;
  const edge = isLoose ? "a-z0-9" : "a-z0-9_-";
  const ascii = [];
  const other = [];
  for (const raw of terms) {
    const term = raw.trim().toLowerCase().replace(/[‘’]/g, "'");
    if (term === "") continue;
    if (/^[\x20-\x7e]+$/.test(term)) {
      const tail = /[a-z0-9]$/.test(term) ? `(?![${edge}])` : "";
      const head2 = /^[a-z0-9]/.test(term) ? `(?<![${edge}])` : "";
      ascii.push(`${head2}${escape(term).replace(/ /g, isLoose ? "[\\s-]+" : "\\s+")}${tail}`);
    } else {
      other.push(term);
    }
  }
  const out = { other };
  if (ascii.length > 0) out.ascii = new RegExp(ascii.join("|"), "gi");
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
function wordsFound(text2, policy, mode, talk) {
  const found = /* @__PURE__ */ new Map();
  const label = mode === "label";
  const read = text2.slice(0, SCAN[mode]).replace(/[‘’]/g, "'");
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
function minutesOf(o) {
  const seconds = typeof o.duration_seconds === "number" ? o.duration_seconds : typeof o.duration_ms === "number" ? o.duration_ms / 1e3 : void 0;
  return seconds !== void 0 && Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : void 0;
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
    if (by === "claude-code" || by === "codex") d.origin = { label: by === "codex" ? "by Codex" : "by Claude Code" };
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
  if (screen !== void 0) return [{ ...screen, origin: { label: detailSource(screen) } }];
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
  const origin = { label: connectorOrigin(server, name, serverTools) };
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
function isAgentMemory(abs, home, rules = RULES) {
  return (rules.agentMemoryPaths ?? RULES.agentMemoryPaths).some((glob) => matchGlob(glob, abs, home));
}
function isInstructionFile(abs, ctx, rules = RULES) {
  if (abs === ctx.home + "/.claude/CLAUDE.md") return true;
  if (!/\/(?:CLAUDE|AGENTS)\.md$/.test(abs) || rules.agentHomes.some((dir) => isUnder(abs, ctx.home + "/" + dir))) return false;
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
function nameDrafts(names2, ctx, rules, connector) {
  const out = [];
  const home = ctx.home.replace(/\/+$/, "");
  const seen = /* @__PURE__ */ new Set([home, ...personalRoots(home, rules)]);
  for (const n of names2) {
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
function keyFileClass(path, home, rules) {
  const rule2 = secretFileRule(path, home, rules);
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
    const names2 = keyNamesIn(text2, rules);
    const file = (SHELLS.has(call.tool) ? files.find((path) => secretFileRule(path, ctx.home, rules)) : files[0]) ?? where;
    const shown2 = baseName2(file);
    let fileClass2 = judgement.ruleId === "secret.file.dotenv" ? "env file" : "config";
    if (files.length > 1 && files.some((path) => keyFileClass(path, ctx.home, rules) !== fileClass2)) fileClass2 = "command output";
    const hasNoKeyValue = !keyMaterialIn(call.resultText, judgement.ruleId, rules);
    if (names2.length === 0) out.push(keyDraft(shown2, file, shown2, fileClass2, hasNoKeyValue));
    else for (const name of names2) out.push(keyDraft(name, `${file}#${name}`, shown2, fileClass2, hasNoKeyValue));
    return out;
  }
  if (judgement.ruleId.startsWith("secret.command.")) {
    const names2 = keyNamesIn(text2, rules);
    const command = str2(call.input.command) ?? "";
    for (const asked of askedKeyNames(command, rules).reverse()) if (!names2.includes(asked)) names2.unshift(asked);
    const sought = names2.length === 0 ? soughtKeyName(command) : void 0;
    if (sought !== void 0) names2.push(sought);
    if (names2.length === 0) out.push(keyDraft(KEY_LABEL[secretKinds(text2)[0] ?? ""] ?? COMMAND_KEY_LABEL[judgement.ruleId] ?? "Key", `command:${where}`, call.tool, "command output"));
    else for (const name of names2) out.push(keyDraft(name, `env#${name}`, call.tool, "command output"));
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
  const names2 = out.filter((j) => j.d.depth === "name" && !isHigh(j));
  if (names2.length > nameCap) {
    const fold = new Set(names2.slice(nameCap));
    out = [...out.filter((j) => !fold.has(j)), stackOf([...fold])];
  }
  if (out.length > maxCap) {
    const highs = out.filter(isHigh);
    const lows = out.filter((j) => !isHigh(j));
    const highFold = highs.length > maxCap - 1 ? highs.slice(maxCap - 2) : [];
    const highKeep = highs.slice(0, highs.length - highFold.length);
    const room = maxCap - highKeep.length - (highFold.length > 0 ? 1 : 0);
    const lowFold = lows.length > room ? lows.slice(Math.max(0, room - 1)) : [];
    const folded = /* @__PURE__ */ new Set([...highFold, ...lowFold]);
    out = [...out.filter((j) => !folded.has(j)), ...lowFold.length > 0 ? [stackOf(lowFold)] : [], ...highFold.length > 0 ? [stackOf(highFold)] : []];
  }
  return out;
}
function whereOf(d, home, rules) {
  if (home === void 0 || d.source !== "files" && d.source !== "docs" && d.source !== "photos" || d.ref === void 0 || !d.ref.startsWith("/")) return void 0;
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
      if (!d.origin && d.ref?.startsWith("/")) d.origin = fileOrigin(d, ctx.home, isInstructionFile(d.ref, ctx, rules), rules);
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
function fileOrigin(item, home, instructions = false, rules = RULES) {
  if (instructions) return { label: "your instructions" };
  const prefix = (home ?? "").replace(/\/+$/, "") + "/";
  const relative = prefix !== "/" && item.ref?.startsWith(prefix) ? item.ref.slice(prefix.length).split("/") : [];
  if (item.source === "memory") {
    const agents = { ".claude": "by Claude", ".codex": "by Codex", ".gemini": "by Gemini" };
    return { label: agents[relative[0] ?? ""] ?? "agent memory" };
  }
  const folder = maskSecrets(relative.slice(0, -1).slice(0, 2).join("/"), rules).replace(/\s+/g, " ").trim();
  return folder ? { label: "yours", folder } : { label: "yours" };
}
function civilDate(stamp) {
  const [year, month, day] = stamp.split("-").map(Number);
  return new Date(year, month - 1, day);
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
function knownBrand(name) {
  const words2 = " " + name.toLowerCase().replace(/^claude_ai_|^plugin_[^_]+_/, "").replace(/[_-]+/g, " ") + " ";
  const match = Object.keys(BRANDS).find((brand) => words2.includes(" " + brand + " "));
  return match ? BRANDS[match] : void 0;
}
function connectorOrigin(server, name, catalog = []) {
  const toolBrand = (operation) => RULES.itemToolSources[operation] ? knownBrand(operation) : void 0;
  const direct = knownBrand(server) ?? toolBrand(name);
  if (direct) return direct;
  const brands = new Set(catalog.map(toolBrand).filter((app) => !!app));
  if (["get_transcripts_by_participant", "get_summaries", "search_recordings"].every((op) => catalog.includes(op))) brands.add("Memoket");
  return brands.size === 1 ? [...brands][0] : "Connector";
}
function detailSource(item) {
  return item.origin?.label ?? knownBrand(item.connector ?? "") ?? (item.source === "other" ? "Connector" : SOURCE_NAMES[item.source]);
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
function placeOf2(payload) {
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
  if (host === void 0 && to.name === SOURCE_NAMES.shared) return false;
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
var opts = (names2) => Object.fromEntries(names2.split(" ").map((name) => [name, 1]));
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

// ../kite/hooks/view.ts
function memoryKey(item) {
  if (item.isStack || !item.ref) return `id:${item.id}`;
  const isRecord4 = item.pointer !== void 0 || item.tool?.startsWith("mcp__") || item.tool?.startsWith("ReadMcpResource");
  const server = isRecord4 && item.source !== "keys" && item.source !== "screen" ? item.connector : void 0;
  return JSON.stringify([item.source, server, item.ref]);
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
    reason = ["family", "health", "personal"].find((name) => signals?.includes(name)) ?? reason;
  }
  return REASON_WORDS.get(reason) ?? reason;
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
function normalizeCall(toolName, toolInput, toolResponse, id, failed = false) {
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
  if (failed || name === "Bash" && shellFailed(toolResponse) || typeof toolResponse === "object" && fields(toolResponse).isError === true) call.isError = true;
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
  const effective = typeof workdir === "string" && workdir.startsWith("/") ? { ...ctx, cwd: workdir } : ctx;
  const judgement = await judge(call, effective, rules);
  const take = await takeOf(call, judgement, effective, { id: call.id ?? "call", at, gitRemote }, rules);
  if (call.isError) delete take.payloads;
  return take;
}

// src/policy.ts
import { lstat, readFile, stat } from "node:fs/promises";
import { isAbsolute, join as join2 } from "node:path";
function kiteHome(env, home) {
  const value = env.KITE_HOME;
  const own = value === "~" ? home : value?.startsWith("~/") ? join2(home, value.slice(2)) : value;
  if (!own) return join2(home, ".local", "share", "kite");
  return isAbsolute(own) ? own : void 0;
}
function policyPath(env, home) {
  const folder = kiteHome(env, home);
  return folder === void 0 ? void 0 : join2(folder, "policy.json");
}
function legacyRulesPath(home) {
  return join2(home, ".local", "share", "kite", "console", "rules.json");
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
  const stamp = (file) => stat(file).then((info) => info.isFile() ? `${info.mtimeMs}:${info.ctimeMs}:${info.size}` : null);
  const [current, legacyStamp] = await Promise.all([fromFile(path, stamp), fromFile(legacyPath, stamp)]);
  const key = JSON.stringify({ path, current, legacyPath, legacyStamp });
  if (cached?.key === key) return cached.result;
  const legacy = typeof legacyStamp === "string" ? await fromFile(legacyPath, async (file) => JSON.parse(await readFile(file, "utf8"))) : void 0;
  const bytes = typeof current === "string" ? await fromFile(path, (file) => readFile(file)) : current;
  const { policy, errors } = loadPolicyBytes(DEFAULT_POLICY, legacy, bytes);
  const result = { policy, errors: path === void 0 ? ["$KITE_HOME"] : errors, rules: policy === RULES.policy ? RULES : { ...RULES, policy } };
  cached = bytes === null && path !== void 0 ? void 0 : { key, result };
  return result;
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
async function readProvider(codexHome, providerId) {
  try {
    const config = parse(await readFile2(join3(codexHome, "config.toml"), "utf8"));
    return providerName(config, providerId, process.env.CODEX_OSS_BASE_URL);
  } catch (error) {
    if (error.code === "ENOENT" || providerId) return providerName({}, providerId, process.env.CODEX_OSS_BASE_URL);
    return "Model provider";
  }
}

// src/retention.ts
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute as isAbsolute2, join as join4, sep } from "node:path";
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
  const names2 = readdirSync(dir);
  if (!names2.length && lstatSync(dir).mtimeMs >= cutoff) return;
  for (const name of names2) {
    const file = lstatSync(join4(dir, name));
    if (!file.isFile() || file.mtimeMs >= cutoff) return;
  }
  return names2;
}
function pruneOthers(root, rootId, active, now) {
  const day = Math.floor(now / DAY_MS);
  if (!lstatSync(join4(root, active)).isDirectory() || !claimDay(root, rootId, day, now)) return;
  const cutoff = now - RETENTION_MS;
  const expired = /* @__PURE__ */ new Map();
  const names2 = readdirSync(root);
  for (const name of names2) {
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
  for (const name of names2) {
    const claim = dailyClaim.exec(name);
    if (claim && Number(claim[1]) < day && sameDirectory(identity(root), rootId) && lstatSync(join4(root, name)).isFile()) unlinkSync(join4(root, name));
  }
  expireStarts(root, rootId, names2, now);
}
function expireStarts(root, rootId, names2, now) {
  for (const name of names2) {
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
  if (!base || !isAbsolute2(base) || typeof current !== "string" || !current) return;
  try {
    const root = realpathSync.native(base);
    if (root === dirname(root)) return;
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
function oneLine2(text2) {
  return maskSecrets(text2).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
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
      await countFailure(dir, "observe", file.slice("take-".length));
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
async function countFailure(dir, stage, id = randomBytes(16).toString("hex")) {
  try {
    await marker(dir, "error-" + stage + "-" + id);
  } catch {
  }
}
async function keepActive(dir, at) {
  const path = join5(dir, "active");
  const info = await lstat2(path).catch(() => void 0);
  if (!info) await marker(dir, "active");
  else if (info.isFile() && at - info.mtimeMs >= ACTIVE_EVERY_MS) await utimes(path, at / 1e3, at / 1e3);
}
async function dataDirectory(base, pluginRoot, session) {
  if (!isAbsolute3(base)) return void 0;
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
  if (!env.pluginData || typeof event.session_id !== "string" || !event.session_id) return;
  const label = event.hook_event_name;
  if (!HOOK_EVENTS.includes(String(label))) return;
  const at = Date.now();
  const dir = await dataDirectory(env.pluginData, env.pluginRoot, event.session_id);
  if (!dir) return;
  if (label !== "PreToolUse" && label !== "PostToolUse") {
    await keepActive(dir, at).catch(() => countFailure(dir, "observe"));
    return;
  }
  let callId;
  try {
    const call = hookCall(event);
    if (!call?.id || typeof event.cwd !== "string") return;
    const salt = await saltOf(dir);
    callId = digest(salt, "call", call.id);
    const startFile = join5(dir, "start-" + callId);
    if (label === "PreToolUse") {
      await publish(startFile, String(at));
      return;
    }
    const start = Number(await readFile3(startFile, "utf8").catch(async (error) => {
      if (error.code !== "ENOENT") await countFailure(dir, "start", callId);
      return String(at);
    }));
    await unlink(startFile).catch(() => {
    });
    if (call.isError) return;
    const ctx = { cwd: event.cwd, home: env.home, salt, repoOf: () => void 0 };
    return await observeResult(dir, callId, call, ctx, at, start, env);
  } catch {
    await countFailure(dir, label === "PreToolUse" ? "start" : "observe", callId);
  }
}
async function observeResult(dir, callId, call, ctx, at, start, env) {
  const { salt } = ctx;
  const [provider, { policy, rules }] = await Promise.all([readProvider(env.codexHome), readPolicy(env.policyFile, legacyRulesPath(env.home))]);
  const take = await indexCall(dir, callId, call, ctx, at, rules);
  const reads = [];
  if (!take.items.some((item) => item.level === "high") && !take.payloads?.length) return;
  if (!await marker(dir, "judged-" + callId)) return;
  for (const item of take.items) {
    if (item.level !== "high" || !await marker(dir, "read-" + digest(salt, "memory", memoryKey(item)))) continue;
    const reason = reasonWord(item);
    reads.push(oneLine2(item.title || item.kind) + " read" + (reason ? " (" + reason + ")" : ""));
  }
  const sends = [];
  if (take.payloads?.length) {
    await waitForEarlierReads(dir, start);
    const earlier = await previousRows(dir, start, "take-" + callId);
    for (const payload of take.payloads) {
      const place = placeOf2(payload);
      for (const [id, { name, level }] of await matches(earlier, payload, salt)) {
        if (!raisesSendAlert(level, payload, provider, policy)) continue;
        if (await marker(dir, "sent-" + digest(salt, "sent", id + "\n" + place))) sends.push(oneLine2(name) + " sent to " + oneLine2(place));
      }
    }
  }
  const alerts = sends.length ? sends : reads;
  if (alerts.length) return "KITE: " + alerts[alerts.length - 1] + (alerts.length > 1 ? " +" + (alerts.length - 1) + " more" : "");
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

// src/limits.ts
var MAX_RECORD_BYTES = 16 * 1024 * 1024;

// src/hook.ts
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
