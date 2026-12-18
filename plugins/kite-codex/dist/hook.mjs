// src/hook.ts
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// ../kite/hooks/display-data.ts
var DISPLAY_CLASSES = {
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
      "schema contracts"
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
};

// ../kite/hooks/paths.ts
var WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
function isWindowsPath(path) {
  return WINDOWS_ROOT.test(path);
}

// ../kite/hooks/labels.ts
var CLASS_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function kiteHomeFrom(configured, home) {
  if (!configured) return `${home}/.local/share/kite`;
  const windows = isWindowsPath(home);
  const dir = configured === "~" ? home : configured.startsWith("~/") ? home + configured.slice(1) : configured;
  if (windows ? !isWindowsPath(dir) : !dir.startsWith("/")) return void 0;
  const trimmed = dir.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  return trimmed === "" || /^[A-Za-z]:$/.test(trimmed) ? dir : trimmed;
}
function edited(list2, edits) {
  const out = new Set(list2);
  for (const edit of edits) {
    if (edit.startsWith("!")) out.delete(edit.slice(1));
    else out.add(edit);
  }
  return [...out];
}
var flag = (value) => typeof value === "boolean";
var text = (pattern) => (value) => typeof value === "string" && pattern.test(value);
var oneOf = (...values) => (value) => typeof value === "string" && values.includes(value);
var tier = oneOf("never", "ask", "task", "open");
var identifier = text(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
var domain = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
var host = text(new RegExp(`^(?:${domain}(?:\\.${domain})*|\\*\\.${domain}(?:\\.${domain})+)$`));
function fields(checks) {
  return (value) => isRecord(value) && Object.entries(value).every(([key, field]) => Object.hasOwn(checks, key) && checks[key](field));
}
function list(check) {
  return (value) => Array.isArray(value) && new Set(value).size === value.length && value.every(check);
}
function oneOrMore(check) {
  return (value) => Array.isArray(value) ? value.length > 0 && list(check)(value) : check(value);
}
function validRules(classes2) {
  const ids = /* @__PURE__ */ new Set();
  const conditions = {
    tier: oneOrMore(tier),
    class: oneOrMore((name) => typeof name === "string" && Object.hasOwn(classes2, name)),
    place: oneOrMore(oneOf("same-project", "other-project", "everywhere")),
    speaker: oneOrMore(oneOf("user", "agent", "other")),
    origin: oneOrMore(oneOf("user", "agent")),
    trust: oneOrMore(oneOf("user", "external")),
    agent: oneOrMore(identifier)
  };
  const rules = (read) => {
    const closed = read ? "withhold" : "refuse";
    const action = read ? oneOf("share", "summary", "ask", closed) : oneOf("store", closed);
    const condition = fields(read ? { ...conditions, crossing: flag, own: flag } : { ...conditions, forgotten: flag });
    const check = fields({ id: identifier, if: condition, then: action });
    return (value) => Array.isArray(value) && value.every((rule) => {
      if (!check(rule) || !rule.id || !rule.then || rule.id.startsWith("kite.") || ids.has(rule.id)) return false;
      ids.add(rule.id);
      const when = rule.if;
      if (!when) return true;
      if (!Object.keys(when).length) return false;
      return rule.then === closed || ![when.tier].flat().includes("never") && ![when.class].flat().includes("secret");
    });
  };
  return fields({ read: rules(true), write: rules(false) });
}
function validClass(base, edit) {
  const pattern = base ? /^!?\s*[^\s!]/ : /^\s*[^\s!]/;
  const terms = (words = []) => (value) => list((term) => typeof term === "string" && term.length <= 200 && pattern.test(term) && !/[\ud800-\udfff]/u.test(term))(value) && edited(words, value).length <= 1e3;
  if (!base && (!edit.tier || !Array.isArray(edit.words) || !edit.words.length)) return false;
  return fields({
    tier,
    alert: flag,
    talkOnly: flag,
    words: terms(base?.words),
    context: terms(base?.context),
    except: terms(base?.except)
  })(edit);
}
function policyClasses(json) {
  if (!isRecord(json)) return;
  const { classes: changes = {} } = json;
  if (!isRecord(changes)) return;
  const classes2 = { ...DISPLAY_CLASSES };
  for (const [name, edit] of Object.entries(changes)) {
    if (!CLASS_NAME.test(name) || !isRecord(edit) || !Object.keys(edit).length) return;
    const base = Object.hasOwn(classes2, name) ? classes2[name] : void 0;
    const valid2 = name === "secret" ? fields({ tier: oneOf("never"), alert: flag })(edit) : validClass(base, edit);
    if (!valid2) return;
    const change = edit;
    classes2[name] = {
      tier: change.tier ?? base.tier,
      alert: change.alert ?? base?.alert ?? false,
      talkOnly: change.talkOnly ?? base?.talkOnly ?? false,
      context: edited(base?.context ?? [], change.context ?? []),
      words: edited(base?.words ?? [], change.words ?? []),
      except: edited(base?.except ?? [], change.except ?? [])
    };
  }
  const valid = fields({
    $schema: (value) => typeof value === "string" && !/[\ud800-\udfff]/u.test(value),
    extends: oneOf("kite-default@0.2", "kite-default@0.1"),
    classes: isRecord,
    rules: validRules(classes2),
    places: fields({ trusted: list(host) }),
    alerts: fields({ send: oneOf("any", "private", "high") })
  });
  return valid(json) ? classes2 : void 0;
}
function displayClasses(json) {
  return policyClasses(json) ?? DISPLAY_CLASSES;
}

// ../kite/hooks/secrets.ts
function snake(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
var SECRET_NAME = "(^|[_-])(api[_-]?key|access[_-]?key|secret|secret[_-]?key|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|passw(or)?d|passwd|pass|credentials?|private[_-]?key|session[_-]?key|(gh|github|gitlab)[_-]?pat|dsn|key|database[_-]?url)($|[_-])";
var secretName = new RegExp(SECRET_NAME, "i");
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
    re: new RegExp(L + "(sk-ant-[A-Za-z0-9_-]{32,})" + T, "g"),
    check: (s) => {
      const body = s.slice(7);
      const c = classes(body);
      return body.length >= 32 && c.upper && c.lower && c.digit && looksRandom(body.replace(/^(api|admin|oat|sid)\d\d-/, ""), s);
    }
  },
  {
    re: new RegExp(L + "(sk-or-v1-[0-9a-f]{64})" + T, "g"),
    check: (s) => looksRandom(s.slice(9), s)
  },
  {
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
    re: new RegExp(L + "((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,})" + T, "g"),
    check: (s) => looksRandom(s.slice(4), s)
  },
  {
    re: new RegExp(L + "(github_pat_[A-Za-z0-9_]{60,})" + T, "g"),
    check: (s) => looksRandom(s.slice(11), s)
  },
  {
    re: new RegExp(L + "((?:AKIA|ASIA)[A-Z0-9]{16})" + T, "g"),
    check: (s) => {
      const body = s.slice(4);
      return !PLACEHOLDER.test(s) && !hasRun(body, 5) && new Set(body).size >= 8 && entropy(body) >= 3;
    }
  },
  {
    re: new RegExp(L + "(xox[abposr]-[A-Za-z0-9-]{10,})" + T, "g"),
    check: (s) => {
      const body = s.slice(5);
      return body.length >= 20 && /[0-9]/.test(body) && looksRandom(body.replace(/-/g, ""), s);
    }
  },
  {
    re: new RegExp(L + "(AIza[0-9A-Za-z_-]{35})" + T, "g"),
    check: (s) => looksRandom(s.slice(4), s)
  },
  {
    re: new RegExp(L + "((?:sk|rk)_live_[0-9A-Za-z]{24,})" + T, "g"),
    check: (s) => looksRandom(s.slice(8), s)
  },
  {
    re: /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{20,})/g,
    check: (s) => {
      const last = s.slice(s.lastIndexOf("/") + 1);
      return last.length >= 16 && looksRandom(last, s);
    }
  },
  {
    re: new RegExp(L + "(glpat-[A-Za-z0-9_-]{20,})" + T, "g"),
    check: (s) => looksRandom(s.slice(6), s)
  },
  {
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
    out.push({ start: first, end: last + 1 });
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
      if (p.check(secret)) spans.push({ start, end: start + secret.length });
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
var NOT_A_VALUE = /^(true|false|null|none|undefined|nil|yes|no|string|number|boolean|bool|str|int|integer|float|any|unknown|object|bytes|optional|required|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]*>|\*+|•+)[?;,]?$/i;
function assignmentSpans(text2) {
  const out = [];
  const push = (name, valueStart, value, json2 = false) => {
    const v = value.trim();
    if (v.length < 4 || NOT_A_VALUE.test(v)) return;
    if (!secretName.test(snake(name))) return;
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
function maskSecrets(text2) {
  if (typeof text2 !== "string" || text2.length === 0) return typeof text2 === "string" ? text2 : "";
  try {
    const edits = [];
    for (const s of scan(text2)) edits.push({ start: s.start, end: s.end, keep: 4 });
    for (const s of assignmentSpans(text2)) edits.push({ start: s.start, end: s.end, keep: 0 });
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

// ../kite/hooks/sensitivity.ts
var DEFAULT_ORDER = ["health", "salary", "money", "identity", "legal", "family", "personal"];
function classOrder(classes2 = DISPLAY_CLASSES) {
  return [...DEFAULT_ORDER, ...Object.keys(classes2).filter((name) => name !== "secret" && !DEFAULT_ORDER.includes(name))];
}
var CONTENT_SCAN = 2e4;
var SCAN = { label: 2e3, content: CONTENT_SCAN };
var SHORT_CONTENT = 600;
var EMPTY = [];
var DOCTOR = /(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+/g;
var compiled = /* @__PURE__ */ new WeakMap();
var compiledLoose = /* @__PURE__ */ new WeakMap();
function escape(text2) {
  return text2.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}
var FOLD_RUNS = "00C0:23:32:1 00D8:7:32:1 0100:24:1:2 0132:3:1:2 0139:8:1:2 014A:23:1:2 0178:1:-121:1 0179:3:1:2 0181:1:210:1 0182:2:1:2 0186:1:206:1 0187:1:1:1 0189:2:205:1 018B:1:1:1 018E:1:79:1 018F:1:202:1 0190:1:203:1 0191:1:1:1 0193:1:205:1 0194:1:207:1 0196:1:211:1 0197:1:209:1 0198:1:1:1 019C:1:211:1 019D:1:213:1 019F:1:214:1 01A0:3:1:2 01A6:1:218:1 01A7:1:1:1 01A9:1:218:1 01AC:1:1:1 01AE:1:218:1 01AF:1:1:1 01B1:2:217:1 01B3:2:1:2 01B7:1:219:1 01B8:1:1:1 01BC:1:1:1 01C4:1:2:1 01C5:1:1:1 01C7:1:2:1 01C8:1:1:1 01CA:1:2:1 01CB:9:1:2 01DE:9:1:2 01F1:1:2:1 01F2:2:1:2 01F6:1:-97:1 01F7:1:-56:1 01F8:20:1:2 0220:1:-130:1 0222:9:1:2 023A:1:10795:1 023B:1:1:1 023D:1:-163:1 023E:1:10792:1 0241:1:1:1 0243:1:-195:1 0244:1:69:1 0245:1:71:1 0246:5:1:2 0370:2:1:2 0376:1:1:1 037F:1:116:1 0386:1:38:1 0388:3:37:1 038C:1:64:1 038E:2:63:1 0391:17:32:1 03A3:9:32:1 03CF:1:8:1 03D8:12:1:2 03F4:1:-60:1 03F7:1:1:1 03F9:1:-7:1 03FA:1:1:1 03FD:3:-130:1 0400:16:80:1 0410:32:32:1 0460:17:1:2 048A:27:1:2 04C0:1:15:1 04C1:7:1:2 04D0:48:1:2 0531:38:48:1 1E00:75:1:2 1E9E:1:-7615:1 1EA0:48:1:2 FF21:26:32:1";
var FOLD = /* @__PURE__ */ new Map();
for (const run of FOLD_RUNS.split(" ")) {
  const [start, count, delta, step] = run.split(":").map((part, i) => i === 0 ? parseInt(part, 16) : Number(part));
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
  const head = `(?<![${edge}])`;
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
      const body = escape(term).replace(spaces, (run) => space + (run.length === 1 ? "+" : `{${run.length},}`));
      ascii.push([needsEdge, body + tail]);
    } else {
      other.push(term);
    }
  }
  const out = { other };
  if (ascii.length > 0) {
    const source = ascii.every(([needsEdge]) => needsEdge) ? head + "(?:" + ascii.map(([, body]) => body).join("|") + ")" : ascii.map(([needsEdge, body]) => needsEdge ? head + body : body).join("|");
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
    out = out.replace(m.ascii, (hit) => " ".repeat(hit.length));
  }
  for (const term of m.other) out = out.split(term).join(" ".repeat(term.length));
  return out;
}
function* regexHits(text2, name, ascii, limit = Infinity) {
  let count = 0;
  for (const pattern of [name === "health" ? DOCTOR : void 0, ascii]) {
    if (!pattern) continue;
    for (const [hit] of text2.matchAll(pattern)) {
      yield hit;
      if (++count > limit) break;
    }
  }
}
function wordsFound(text2, classes2, mode, talk) {
  const found = /* @__PURE__ */ new Map();
  const plain = text2.slice(0, SCAN[mode]).replace(/[‘’]/g, "'");
  const read = folded(plain, false);
  const label = mode === "label";
  const input = label ? read.replace(/_/g, " ") : read;
  const oneHit = mode !== "content" || input.length <= SHORT_CONTENT;
  for (const name of classOrder(classes2)) {
    const cls = classes2[name];
    if (cls.talkOnly && !talk) continue;
    const clean = withoutExceptions(input, cls.except, label);
    const { ascii, other } = matcherOf(cls.words ?? EMPTY, label);
    const seen = /* @__PURE__ */ new Set();
    let count = 0;
    for (const hit of regexHits(clean, name, ascii, 50)) {
      seen.add(hit.toLowerCase().replace(/\s+/g, " "));
      count++;
    }
    for (const term of other) {
      let at = clean.indexOf(term);
      if (at >= 0) seen.add(term);
      while (at >= 0 && count < 3) {
        count++;
        at = clean.indexOf(term, at + term.length);
      }
    }
    if (oneHit ? count > 0 : seen.size >= 2 || count >= 3) found.set(name, seen);
  }
  return found;
}
function emphasis(title, text2, classes2 = DISPLAY_CLASSES) {
  const labels = wordsFound(title, classes2, "label", false);
  const content = wordsFound(text2, classes2, "content", false);
  let reason;
  for (const name of classOrder(classes2)) {
    if (!labels.has(name) && !content.has(name)) continue;
    const cls = classes2[name];
    if (cls.alert) return { level: "high", reason: name };
    if (cls.tier === "never" || cls.tier === "ask") reason ??= name;
  }
  return reason ? { level: "private", reason } : { level: "ordinary" };
}

// ../kite/hooks/items.ts
var READ_TOOLS = [
  "mcp__kite_memory__request_access",
  "mcp__kite_memory__recall",
  "mcp__kite_memory__query",
  "mcp__kite_memory__history",
  "mcp__kite_memory__overview"
];
function sharedMemoryOp(tool) {
  if (READ_TOOLS.some((name) => name === tool)) return "read";
  if (tool === "mcp__kite_memory__remember_conversation" || tool === "mcp__kite_memory__remember") return "store";
  if (tool === "mcp__kite_memory__forget") return "forget";
}
function str(v) {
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
function parseLoose(text2) {
  if (!text2 || text2.trimStart().startsWith("<persisted-output>")) return;
  const start = text2.search(/[\[{]/);
  const end = Math.max(text2.lastIndexOf("}"), text2.lastIndexOf("]"));
  if (start < 0 || end <= start) return;
  try {
    return JSON.parse(text2.slice(start, end + 1));
  } catch {
    return;
  }
}
function sharedResult(text2) {
  const root = parseLoose(text2);
  if (!isRecord(root)) return void 0;
  if (Object.keys(root).length === 1 && typeof root.result === "string") {
    const inner = parseLoose(root.result);
    return isRecord(inner) ? inner : void 0;
  }
  return root;
}
function stringsOf(value) {
  return Array.isArray(value) ? value.map(str).filter((s) => s !== void 0) : [];
}
function heldClasses(note) {
  return [...new Set(stringsOf(note.classes).filter((name) => CLASS_NAME.test(name)))];
}
function sharedRows(result) {
  const rows = Array.isArray(result?.notes) ? result.notes.filter(isRecord) : [];
  const review = isRecord(result?.review) ? result.review.notes : void 0;
  if (!Array.isArray(review)) return rows;
  const listed = new Set(rows.map((note) => str(note.id)));
  for (const note of review) {
    if (!isRecord(note)) continue;
    const id = str(note.id);
    if (id && listed.has(id)) continue;
    listed.add(id);
    rows.push(note);
  }
  return rows;
}
var disclosed = /* @__PURE__ */ new WeakMap();
function memoryItems(tool, text2, agentId, classes2) {
  return memoryResult(tool, text2, agentId, classes2) ?? [];
}
function memoryResult(tool, text2, agentId, classes2) {
  if (sharedMemoryOp(tool) !== "read") return [];
  const items = [];
  const result = sharedResult(text2);
  if (!result) return;
  for (const entry of [result, result.review]) {
    if (isRecord(entry) && "notes" in entry && (!Array.isArray(entry.notes) || !entry.notes.every(isRecord))) return;
  }
  for (const note of sharedRows(result)) {
    const body = note.held || note.action !== void 0 && note.action !== "share" ? void 0 : str(note.text);
    if (body === void 0 && !note.held && !Array.isArray(note.classes) && note.action !== "summary") continue;
    const id = str(note.id);
    const title = body ? oneLine(body.split("\n", 1)[0], 80) : "";
    const item = {
      ref: id,
      source: "shared",
      kind: "note",
      title,
      agentId,
      depth: body ? "full" : "subject",
      level: "ordinary"
    };
    if (body) {
      const content = [body, str(note.source), ...stringsOf(note.topics)].join("\n");
      if (!classes2) disclosed.set(item, content.slice(0, CONTENT_SCAN));
      Object.assign(item, emphasis(title, content, classes2));
    } else {
      item.classes = heldClasses(note);
      item.requestable = note.requestable === true;
    }
    const by = str(note.by);
    if (by) {
      if (!id?.includes(".~") && by === "claude-code") item.writer = "Claude Code";
      else if (!id?.includes(".~") && by === "codex") item.writer = "Codex";
      else item.writer = oneLine(by);
    }
    if (note.kind === "recording" || note.kind === "audio") item.recording = true;
    items.push(item);
  }
  return items;
}

// src/adapter.ts
function fields2(value) {
  if (typeof value === "string") {
    try {
      return fields2(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return isRecord(value) ? value : {};
}
function encrypted(block) {
  return block.type === "text" && fields2(block._meta)["codex/encryptedContent"] === true;
}
function blockText(blocks) {
  return blocks.map((block) => {
    if (encrypted(block)) return "";
    if ((block.type === "text" || block.type === "input_text") && typeof block.text === "string") return block.text;
    if (block.type === "resource") {
      const { text: text2 } = fields2(block.resource);
      if (typeof text2 === "string") return text2;
    }
    if (block.type === "image" || block.type === "input_image") return "[image]";
    return "";
  }).filter(Boolean).join("\n");
}
function responseText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return blockText(value.map(fields2));
  if (!isRecord(value)) return;
  const blocks = Array.isArray(value.content) ? value.content.map(fields2) : void 0;
  if (blocks?.some(encrypted)) return blockText(blocks);
  if (value.structuredContent != null) return JSON.stringify(value.structuredContent);
  if (blocks) return blockText(blocks);
  return typeof value.output === "string" ? value.output : JSON.stringify(value);
}
function hookCall(event) {
  if (!isRecord(event) || event.hook_event_name !== "PostToolUse" || typeof event.tool_name !== "string") return;
  const tool = event.tool_name.replace(/^functions\./, "");
  const op = sharedMemoryOp(tool);
  if (!op || typeof event.session_id !== "string" || !event.session_id || typeof event.cwd !== "string") return;
  if (typeof event.tool_use_id !== "string" || !event.tool_use_id || event.tool_input === void 0 || event.tool_response === void 0) return;
  const failed = isRecord(event.tool_response) && event.tool_response.isError === true;
  const read = op === "read" && !failed;
  return { tool, session: event.session_id, id: event.tool_use_id, failed, text: read ? responseText(event.tool_response) : void 0 };
}

// ../kite/hooks/model.ts
function isHeldNote(item) {
  return item.source === "shared" && item.depth === "subject";
}

// ../kite/hooks/view.ts
function classWord(name) {
  return Object.hasOwn(DISPLAY_CLASSES, name) ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}
var REASON_WORDS = /* @__PURE__ */ new Map([
  ["key", "Key"],
  ["key_name", "Name only"],
  ["others_words", "Their words"],
  ["about_you", "About you"],
  ["mail_full", "Mail"]
]);
function reasonWord({ reason, source }) {
  if (reason === void 0) return void 0;
  return source === "shared" ? classWord(reason) : REASON_WORDS.get(reason) ?? classWord(reason);
}

// src/notices.ts
var NOTICE_LIMIT = 256;
function memoryNotice(notes) {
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
  let notice2 = totals + ".";
  for (const [name, count] of classes2) {
    labels.push(count + " " + classWord(name));
    const full = totals + list2(labels) + ".";
    if (full.length > NOTICE_LIMIT) break;
    const left = classes2.size - labels.length;
    if (!left) return full;
    const more = "+" + left + " more class" + (left === 1 ? "" : "es");
    const shortened = totals + list2([...labels, more]) + ".";
    if (shortened.length <= NOTICE_LIMIT) notice2 = shortened;
  }
  return notice2;
}

// src/hook.ts
var MAX_RECORD_BYTES = 16 * 1024 * 1024;
var MAX_MARKERS = 512;
function noteClasses() {
  const home = kiteHomeFrom(process.env.KITE_HOME, homedir());
  if (!home) return;
  try {
    const path = join(home, "policy.json");
    if (!statSync(path).isFile()) return;
    const text2 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
    return displayClasses(JSON.parse(text2));
  } catch {
    return;
  }
}
function trimMarkers(dir, current) {
  const names = readdirSync(dir).filter((name) => name !== current && /^notice-[a-f0-9]{64}$/.test(name));
  if (names.length < MAX_MARKERS) return;
  const markers = names.flatMap((name) => {
    const path = join(dir, name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    return info?.isFile() && info.size === 0 ? [{ path, at: info.mtimeMs }] : [];
  });
  markers.sort((a, b) => b.at - a.at);
  for (const marker of markers.slice(MAX_MARKERS / 2)) unlinkSync(marker.path);
}
function duplicate(session, id) {
  const data = process.env.PLUGIN_DATA;
  if (!data || !isAbsolute(data)) return false;
  try {
    const plugin = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
    let parent = resolve(data);
    while (parent !== dirname(parent) && !lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
    const existing = realpathSync(parent);
    if (existing === plugin || existing.startsWith(plugin + sep)) return false;
    mkdirSync(data, { recursive: true, mode: 448 });
    const dir = realpathSync(data);
    if (dir === dirname(dir) || dir === plugin || dir.startsWith(plugin + sep)) return false;
    const key = createHash("sha256").update(JSON.stringify([session, id])).digest("hex");
    const name = "notice-" + key;
    try {
      writeFileSync(join(dir, name), "", { flag: "wx", mode: 384 });
    } catch (error) {
      return error.code === "EEXIST";
    }
    trimMarkers(dir, name);
  } catch {
    return false;
  }
  return false;
}
async function notice() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes <= MAX_RECORD_BYTES) chunks.push(chunk);
  }
  if (bytes > MAX_RECORD_BYTES) return;
  const event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  const call = hookCall(event);
  if (!call || duplicate(call.session, call.id)) return;
  if (call.failed) return "KITE: Call failed. No notes returned.";
  return memoryNotice(call.text ? memoryItems(call.tool, call.text, void 0, noteClasses()) : []);
}
process.stdout.on("error", () => {
});
var message = await notice().catch(() => void 0);
if (message) process.stdout.write(JSON.stringify({ systemMessage: message }) + "\n");
