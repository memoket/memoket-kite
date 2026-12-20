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
      "\u56DE\u9109\u8B49",
      "work permit",
      "residency permit"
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
      "\u99D5\u7167",
      "work permit",
      "residency permit"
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
      "\u9A57\u7C3D\u8B49\u66F8",
      "work permit status",
      "residence permit status",
      "residency permit status"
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
      "diagnosed",
      "sertraline",
      "fluoxetine",
      "oncologist",
      "neurologist",
      "biopsy results",
      "malignant mass",
      "stitches out"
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
      "diagnosed",
      "sertraline",
      "fluoxetine",
      "oncologist",
      "neurologist",
      "biopsy results",
      "malignant mass",
      "stitches out"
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
      "\u85AA\u6C34\u5230\u8D26",
      "bigger paycheck",
      "paycheck increased"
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
      "\u85AA\u6C34\u5230\u8D26",
      "bigger paycheck",
      "paycheck increased"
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
      "\u50B3\u7968",
      "appear before a judge",
      "driving drunk",
      "probation officer",
      "testify under oath",
      "released on bail"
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
      "\u50B3\u7968",
      "appear before a judge",
      "driving drunk",
      "probation officer",
      "testify under oath",
      "released on bail"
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
      "\u88AB\u6355\u7372",
      "testify under oath button",
      "released on bail status"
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
function pemSpans(text2, out, whole = false) {
  if (!text2.includes("PRIVATE KEY")) return;
  PEM_HEADER.lastIndex = 0;
  let m;
  while ((m = PEM_HEADER.exec(text2)) !== null) {
    const after = m.index + m[0].length;
    const marker = text2.indexOf("-----", after);
    const closed = marker !== -1 && text2.startsWith("-----END", marker);
    const limit = marker === -1 ? text2.length : marker;
    const stop = whole ? limit : Math.min(limit, after + 65536);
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
    if (first === -1) continue;
    if (whole && closed) {
      if (text2.slice(first - 1, last + 2) === "[secret]") continue;
      out.push({ start: first, end: last + 1 });
      PEM_HEADER.lastIndex = marker;
      continue;
    }
    if (count < 64) continue;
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
function hasKey(text2) {
  return scan(text2).length > 0;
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
var WRITE_TOOLS = [
  "mcp__kite_memory__remember",
  "mcp__kite_memory__remember_conversation",
  "mcp__kite_memory__forget"
];
function sharedMemoryOp(tool) {
  if (READ_TOOLS.some((name) => name === tool)) return "read";
  if (WRITE_TOOLS.some((name) => name === tool)) return tool === "mcp__kite_memory__forget" ? "forget" : "store";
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

// ../kite/hooks/secret-data.ts
var BIP39_ENGLISH = ["abandon", "ability", "able", "about", "above", "absent", "absorb", "abstract", "absurd", "abuse", "access", "accident", "account", "accuse", "achieve", "acid", "acoustic", "acquire", "across", "act", "action", "actor", "actress", "actual", "adapt", "add", "addict", "address", "adjust", "admit", "adult", "advance", "advice", "aerobic", "affair", "afford", "afraid", "again", "age", "agent", "agree", "ahead", "aim", "air", "airport", "aisle", "alarm", "album", "alcohol", "alert", "alien", "all", "alley", "allow", "almost", "alone", "alpha", "already", "also", "alter", "always", "amateur", "amazing", "among", "amount", "amused", "analyst", "anchor", "ancient", "anger", "angle", "angry", "animal", "ankle", "announce", "annual", "another", "answer", "antenna", "antique", "anxiety", "any", "apart", "apology", "appear", "apple", "approve", "april", "arch", "arctic", "area", "arena", "argue", "arm", "armed", "armor", "army", "around", "arrange", "arrest", "arrive", "arrow", "art", "artefact", "artist", "artwork", "ask", "aspect", "assault", "asset", "assist", "assume", "asthma", "athlete", "atom", "attack", "attend", "attitude", "attract", "auction", "audit", "august", "aunt", "author", "auto", "autumn", "average", "avocado", "avoid", "awake", "aware", "away", "awesome", "awful", "awkward", "axis", "baby", "bachelor", "bacon", "badge", "bag", "balance", "balcony", "ball", "bamboo", "banana", "banner", "bar", "barely", "bargain", "barrel", "base", "basic", "basket", "battle", "beach", "bean", "beauty", "because", "become", "beef", "before", "begin", "behave", "behind", "believe", "below", "belt", "bench", "benefit", "best", "betray", "better", "between", "beyond", "bicycle", "bid", "bike", "bind", "biology", "bird", "birth", "bitter", "black", "blade", "blame", "blanket", "blast", "bleak", "bless", "blind", "blood", "blossom", "blouse", "blue", "blur", "blush", "board", "boat", "body", "boil", "bomb", "bone", "bonus", "book", "boost", "border", "boring", "borrow", "boss", "bottom", "bounce", "box", "boy", "bracket", "brain", "brand", "brass", "brave", "bread", "breeze", "brick", "bridge", "brief", "bright", "bring", "brisk", "broccoli", "broken", "bronze", "broom", "brother", "brown", "brush", "bubble", "buddy", "budget", "buffalo", "build", "bulb", "bulk", "bullet", "bundle", "bunker", "burden", "burger", "burst", "bus", "business", "busy", "butter", "buyer", "buzz", "cabbage", "cabin", "cable", "cactus", "cage", "cake", "call", "calm", "camera", "camp", "can", "canal", "cancel", "candy", "cannon", "canoe", "canvas", "canyon", "capable", "capital", "captain", "car", "carbon", "card", "cargo", "carpet", "carry", "cart", "case", "cash", "casino", "castle", "casual", "cat", "catalog", "catch", "category", "cattle", "caught", "cause", "caution", "cave", "ceiling", "celery", "cement", "census", "century", "cereal", "certain", "chair", "chalk", "champion", "change", "chaos", "chapter", "charge", "chase", "chat", "cheap", "check", "cheese", "chef", "cherry", "chest", "chicken", "chief", "child", "chimney", "choice", "choose", "chronic", "chuckle", "chunk", "churn", "cigar", "cinnamon", "circle", "citizen", "city", "civil", "claim", "clap", "clarify", "claw", "clay", "clean", "clerk", "clever", "click", "client", "cliff", "climb", "clinic", "clip", "clock", "clog", "close", "cloth", "cloud", "clown", "club", "clump", "cluster", "clutch", "coach", "coast", "coconut", "code", "coffee", "coil", "coin", "collect", "color", "column", "combine", "come", "comfort", "comic", "common", "company", "concert", "conduct", "confirm", "congress", "connect", "consider", "control", "convince", "cook", "cool", "copper", "copy", "coral", "core", "corn", "correct", "cost", "cotton", "couch", "country", "couple", "course", "cousin", "cover", "coyote", "crack", "cradle", "craft", "cram", "crane", "crash", "crater", "crawl", "crazy", "cream", "credit", "creek", "crew", "cricket", "crime", "crisp", "critic", "crop", "cross", "crouch", "crowd", "crucial", "cruel", "cruise", "crumble", "crunch", "crush", "cry", "crystal", "cube", "culture", "cup", "cupboard", "curious", "current", "curtain", "curve", "cushion", "custom", "cute", "cycle", "dad", "damage", "damp", "dance", "danger", "daring", "dash", "daughter", "dawn", "day", "deal", "debate", "debris", "decade", "december", "decide", "decline", "decorate", "decrease", "deer", "defense", "define", "defy", "degree", "delay", "deliver", "demand", "demise", "denial", "dentist", "deny", "depart", "depend", "deposit", "depth", "deputy", "derive", "describe", "desert", "design", "desk", "despair", "destroy", "detail", "detect", "develop", "device", "devote", "diagram", "dial", "diamond", "diary", "dice", "diesel", "diet", "differ", "digital", "dignity", "dilemma", "dinner", "dinosaur", "direct", "dirt", "disagree", "discover", "disease", "dish", "dismiss", "disorder", "display", "distance", "divert", "divide", "divorce", "dizzy", "doctor", "document", "dog", "doll", "dolphin", "domain", "donate", "donkey", "donor", "door", "dose", "double", "dove", "draft", "dragon", "drama", "drastic", "draw", "dream", "dress", "drift", "drill", "drink", "drip", "drive", "drop", "drum", "dry", "duck", "dumb", "dune", "during", "dust", "dutch", "duty", "dwarf", "dynamic", "eager", "eagle", "early", "earn", "earth", "easily", "east", "easy", "echo", "ecology", "economy", "edge", "edit", "educate", "effort", "egg", "eight", "either", "elbow", "elder", "electric", "elegant", "element", "elephant", "elevator", "elite", "else", "embark", "embody", "embrace", "emerge", "emotion", "employ", "empower", "empty", "enable", "enact", "end", "endless", "endorse", "enemy", "energy", "enforce", "engage", "engine", "enhance", "enjoy", "enlist", "enough", "enrich", "enroll", "ensure", "enter", "entire", "entry", "envelope", "episode", "equal", "equip", "era", "erase", "erode", "erosion", "error", "erupt", "escape", "essay", "essence", "estate", "eternal", "ethics", "evidence", "evil", "evoke", "evolve", "exact", "example", "excess", "exchange", "excite", "exclude", "excuse", "execute", "exercise", "exhaust", "exhibit", "exile", "exist", "exit", "exotic", "expand", "expect", "expire", "explain", "expose", "express", "extend", "extra", "eye", "eyebrow", "fabric", "face", "faculty", "fade", "faint", "faith", "fall", "false", "fame", "family", "famous", "fan", "fancy", "fantasy", "farm", "fashion", "fat", "fatal", "father", "fatigue", "fault", "favorite", "feature", "february", "federal", "fee", "feed", "feel", "female", "fence", "festival", "fetch", "fever", "few", "fiber", "fiction", "field", "figure", "file", "film", "filter", "final", "find", "fine", "finger", "finish", "fire", "firm", "first", "fiscal", "fish", "fit", "fitness", "fix", "flag", "flame", "flash", "flat", "flavor", "flee", "flight", "flip", "float", "flock", "floor", "flower", "fluid", "flush", "fly", "foam", "focus", "fog", "foil", "fold", "follow", "food", "foot", "force", "forest", "forget", "fork", "fortune", "forum", "forward", "fossil", "foster", "found", "fox", "fragile", "frame", "frequent", "fresh", "friend", "fringe", "frog", "front", "frost", "frown", "frozen", "fruit", "fuel", "fun", "funny", "furnace", "fury", "future", "gadget", "gain", "galaxy", "gallery", "game", "gap", "garage", "garbage", "garden", "garlic", "garment", "gas", "gasp", "gate", "gather", "gauge", "gaze", "general", "genius", "genre", "gentle", "genuine", "gesture", "ghost", "giant", "gift", "giggle", "ginger", "giraffe", "girl", "give", "glad", "glance", "glare", "glass", "glide", "glimpse", "globe", "gloom", "glory", "glove", "glow", "glue", "goat", "goddess", "gold", "good", "goose", "gorilla", "gospel", "gossip", "govern", "gown", "grab", "grace", "grain", "grant", "grape", "grass", "gravity", "great", "green", "grid", "grief", "grit", "grocery", "group", "grow", "grunt", "guard", "guess", "guide", "guilt", "guitar", "gun", "gym", "habit", "hair", "half", "hammer", "hamster", "hand", "happy", "harbor", "hard", "harsh", "harvest", "hat", "have", "hawk", "hazard", "head", "health", "heart", "heavy", "hedgehog", "height", "hello", "helmet", "help", "hen", "hero", "hidden", "high", "hill", "hint", "hip", "hire", "history", "hobby", "hockey", "hold", "hole", "holiday", "hollow", "home", "honey", "hood", "hope", "horn", "horror", "horse", "hospital", "host", "hotel", "hour", "hover", "hub", "huge", "human", "humble", "humor", "hundred", "hungry", "hunt", "hurdle", "hurry", "hurt", "husband", "hybrid", "ice", "icon", "idea", "identify", "idle", "ignore", "ill", "illegal", "illness", "image", "imitate", "immense", "immune", "impact", "impose", "improve", "impulse", "inch", "include", "income", "increase", "index", "indicate", "indoor", "industry", "infant", "inflict", "inform", "inhale", "inherit", "initial", "inject", "injury", "inmate", "inner", "innocent", "input", "inquiry", "insane", "insect", "inside", "inspire", "install", "intact", "interest", "into", "invest", "invite", "involve", "iron", "island", "isolate", "issue", "item", "ivory", "jacket", "jaguar", "jar", "jazz", "jealous", "jeans", "jelly", "jewel", "job", "join", "joke", "journey", "joy", "judge", "juice", "jump", "jungle", "junior", "junk", "just", "kangaroo", "keen", "keep", "ketchup", "key", "kick", "kid", "kidney", "kind", "kingdom", "kiss", "kit", "kitchen", "kite", "kitten", "kiwi", "knee", "knife", "knock", "know", "lab", "label", "labor", "ladder", "lady", "lake", "lamp", "language", "laptop", "large", "later", "latin", "laugh", "laundry", "lava", "law", "lawn", "lawsuit", "layer", "lazy", "leader", "leaf", "learn", "leave", "lecture", "left", "leg", "legal", "legend", "leisure", "lemon", "lend", "length", "lens", "leopard", "lesson", "letter", "level", "liar", "liberty", "library", "license", "life", "lift", "light", "like", "limb", "limit", "link", "lion", "liquid", "list", "little", "live", "lizard", "load", "loan", "lobster", "local", "lock", "logic", "lonely", "long", "loop", "lottery", "loud", "lounge", "love", "loyal", "lucky", "luggage", "lumber", "lunar", "lunch", "luxury", "lyrics", "machine", "mad", "magic", "magnet", "maid", "mail", "main", "major", "make", "mammal", "man", "manage", "mandate", "mango", "mansion", "manual", "maple", "marble", "march", "margin", "marine", "market", "marriage", "mask", "mass", "master", "match", "material", "math", "matrix", "matter", "maximum", "maze", "meadow", "mean", "measure", "meat", "mechanic", "medal", "media", "melody", "melt", "member", "memory", "mention", "menu", "mercy", "merge", "merit", "merry", "mesh", "message", "metal", "method", "middle", "midnight", "milk", "million", "mimic", "mind", "minimum", "minor", "minute", "miracle", "mirror", "misery", "miss", "mistake", "mix", "mixed", "mixture", "mobile", "model", "modify", "mom", "moment", "monitor", "monkey", "monster", "month", "moon", "moral", "more", "morning", "mosquito", "mother", "motion", "motor", "mountain", "mouse", "move", "movie", "much", "muffin", "mule", "multiply", "muscle", "museum", "mushroom", "music", "must", "mutual", "myself", "mystery", "myth", "naive", "name", "napkin", "narrow", "nasty", "nation", "nature", "near", "neck", "need", "negative", "neglect", "neither", "nephew", "nerve", "nest", "net", "network", "neutral", "never", "news", "next", "nice", "night", "noble", "noise", "nominee", "noodle", "normal", "north", "nose", "notable", "note", "nothing", "notice", "novel", "now", "nuclear", "number", "nurse", "nut", "oak", "obey", "object", "oblige", "obscure", "observe", "obtain", "obvious", "occur", "ocean", "october", "odor", "off", "offer", "office", "often", "oil", "okay", "old", "olive", "olympic", "omit", "once", "one", "onion", "online", "only", "open", "opera", "opinion", "oppose", "option", "orange", "orbit", "orchard", "order", "ordinary", "organ", "orient", "original", "orphan", "ostrich", "other", "outdoor", "outer", "output", "outside", "oval", "oven", "over", "own", "owner", "oxygen", "oyster", "ozone", "pact", "paddle", "page", "pair", "palace", "palm", "panda", "panel", "panic", "panther", "paper", "parade", "parent", "park", "parrot", "party", "pass", "patch", "path", "patient", "patrol", "pattern", "pause", "pave", "payment", "peace", "peanut", "pear", "peasant", "pelican", "pen", "penalty", "pencil", "people", "pepper", "perfect", "permit", "person", "pet", "phone", "photo", "phrase", "physical", "piano", "picnic", "picture", "piece", "pig", "pigeon", "pill", "pilot", "pink", "pioneer", "pipe", "pistol", "pitch", "pizza", "place", "planet", "plastic", "plate", "play", "please", "pledge", "pluck", "plug", "plunge", "poem", "poet", "point", "polar", "pole", "police", "pond", "pony", "pool", "popular", "portion", "position", "possible", "post", "potato", "pottery", "poverty", "powder", "power", "practice", "praise", "predict", "prefer", "prepare", "present", "pretty", "prevent", "price", "pride", "primary", "print", "priority", "prison", "private", "prize", "problem", "process", "produce", "profit", "program", "project", "promote", "proof", "property", "prosper", "protect", "proud", "provide", "public", "pudding", "pull", "pulp", "pulse", "pumpkin", "punch", "pupil", "puppy", "purchase", "purity", "purpose", "purse", "push", "put", "puzzle", "pyramid", "quality", "quantum", "quarter", "question", "quick", "quit", "quiz", "quote", "rabbit", "raccoon", "race", "rack", "radar", "radio", "rail", "rain", "raise", "rally", "ramp", "ranch", "random", "range", "rapid", "rare", "rate", "rather", "raven", "raw", "razor", "ready", "real", "reason", "rebel", "rebuild", "recall", "receive", "recipe", "record", "recycle", "reduce", "reflect", "reform", "refuse", "region", "regret", "regular", "reject", "relax", "release", "relief", "rely", "remain", "remember", "remind", "remove", "render", "renew", "rent", "reopen", "repair", "repeat", "replace", "report", "require", "rescue", "resemble", "resist", "resource", "response", "result", "retire", "retreat", "return", "reunion", "reveal", "review", "reward", "rhythm", "rib", "ribbon", "rice", "rich", "ride", "ridge", "rifle", "right", "rigid", "ring", "riot", "ripple", "risk", "ritual", "rival", "river", "road", "roast", "robot", "robust", "rocket", "romance", "roof", "rookie", "room", "rose", "rotate", "rough", "round", "route", "royal", "rubber", "rude", "rug", "rule", "run", "runway", "rural", "sad", "saddle", "sadness", "safe", "sail", "salad", "salmon", "salon", "salt", "salute", "same", "sample", "sand", "satisfy", "satoshi", "sauce", "sausage", "save", "say", "scale", "scan", "scare", "scatter", "scene", "scheme", "school", "science", "scissors", "scorpion", "scout", "scrap", "screen", "script", "scrub", "sea", "search", "season", "seat", "second", "secret", "section", "security", "seed", "seek", "segment", "select", "sell", "seminar", "senior", "sense", "sentence", "series", "service", "session", "settle", "setup", "seven", "shadow", "shaft", "shallow", "share", "shed", "shell", "sheriff", "shield", "shift", "shine", "ship", "shiver", "shock", "shoe", "shoot", "shop", "short", "shoulder", "shove", "shrimp", "shrug", "shuffle", "shy", "sibling", "sick", "side", "siege", "sight", "sign", "silent", "silk", "silly", "silver", "similar", "simple", "since", "sing", "siren", "sister", "situate", "six", "size", "skate", "sketch", "ski", "skill", "skin", "skirt", "skull", "slab", "slam", "sleep", "slender", "slice", "slide", "slight", "slim", "slogan", "slot", "slow", "slush", "small", "smart", "smile", "smoke", "smooth", "snack", "snake", "snap", "sniff", "snow", "soap", "soccer", "social", "sock", "soda", "soft", "solar", "soldier", "solid", "solution", "solve", "someone", "song", "soon", "sorry", "sort", "soul", "sound", "soup", "source", "south", "space", "spare", "spatial", "spawn", "speak", "special", "speed", "spell", "spend", "sphere", "spice", "spider", "spike", "spin", "spirit", "split", "spoil", "sponsor", "spoon", "sport", "spot", "spray", "spread", "spring", "spy", "square", "squeeze", "squirrel", "stable", "stadium", "staff", "stage", "stairs", "stamp", "stand", "start", "state", "stay", "steak", "steel", "stem", "step", "stereo", "stick", "still", "sting", "stock", "stomach", "stone", "stool", "story", "stove", "strategy", "street", "strike", "strong", "struggle", "student", "stuff", "stumble", "style", "subject", "submit", "subway", "success", "such", "sudden", "suffer", "sugar", "suggest", "suit", "summer", "sun", "sunny", "sunset", "super", "supply", "supreme", "sure", "surface", "surge", "surprise", "surround", "survey", "suspect", "sustain", "swallow", "swamp", "swap", "swarm", "swear", "sweet", "swift", "swim", "swing", "switch", "sword", "symbol", "symptom", "syrup", "system", "table", "tackle", "tag", "tail", "talent", "talk", "tank", "tape", "target", "task", "taste", "tattoo", "taxi", "teach", "team", "tell", "ten", "tenant", "tennis", "tent", "term", "test", "text", "thank", "that", "theme", "then", "theory", "there", "they", "thing", "this", "thought", "three", "thrive", "throw", "thumb", "thunder", "ticket", "tide", "tiger", "tilt", "timber", "time", "tiny", "tip", "tired", "tissue", "title", "toast", "tobacco", "today", "toddler", "toe", "together", "toilet", "token", "tomato", "tomorrow", "tone", "tongue", "tonight", "tool", "tooth", "top", "topic", "topple", "torch", "tornado", "tortoise", "toss", "total", "tourist", "toward", "tower", "town", "toy", "track", "trade", "traffic", "tragic", "train", "transfer", "trap", "trash", "travel", "tray", "treat", "tree", "trend", "trial", "tribe", "trick", "trigger", "trim", "trip", "trophy", "trouble", "truck", "true", "truly", "trumpet", "trust", "truth", "try", "tube", "tuition", "tumble", "tuna", "tunnel", "turkey", "turn", "turtle", "twelve", "twenty", "twice", "twin", "twist", "two", "type", "typical", "ugly", "umbrella", "unable", "unaware", "uncle", "uncover", "under", "undo", "unfair", "unfold", "unhappy", "uniform", "unique", "unit", "universe", "unknown", "unlock", "until", "unusual", "unveil", "update", "upgrade", "uphold", "upon", "upper", "upset", "urban", "urge", "usage", "use", "used", "useful", "useless", "usual", "utility", "vacant", "vacuum", "vague", "valid", "valley", "valve", "van", "vanish", "vapor", "various", "vast", "vault", "vehicle", "velvet", "vendor", "venture", "venue", "verb", "verify", "version", "very", "vessel", "veteran", "viable", "vibrant", "vicious", "victory", "video", "view", "village", "vintage", "violin", "virtual", "virus", "visa", "visit", "visual", "vital", "vivid", "vocal", "voice", "void", "volcano", "volume", "vote", "voyage", "wage", "wagon", "wait", "walk", "wall", "walnut", "want", "warfare", "warm", "warrior", "wash", "wasp", "waste", "water", "wave", "way", "wealth", "weapon", "wear", "weasel", "weather", "web", "wedding", "weekend", "weird", "welcome", "west", "wet", "whale", "what", "wheat", "wheel", "when", "where", "whip", "whisper", "wide", "width", "wife", "wild", "will", "win", "window", "wine", "wing", "wink", "winner", "winter", "wire", "wisdom", "wise", "wish", "witness", "wolf", "woman", "wonder", "wood", "wool", "word", "work", "world", "worry", "worth", "wrap", "wreck", "wrestle", "wrist", "write", "wrong", "yard", "year", "yellow", "you", "young", "youth", "zebra", "zero", "zone", "zoo"];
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

// ../kite/hooks/secret-values.ts
var VALUE_CHARS = /[\uff01-\uff5e\u2010-\u2015\u2212\ufe58\ufe63]/g;
function valueView(text2) {
  return text2.replace(VALUE_CHARS, (mark) => {
    const code = mark.charCodeAt(0);
    return code >= 65281 && code <= 65374 ? String.fromCharCode(code - 65248) : "-";
  });
}
var bip39;
var bip39Words = () => bip39 ??= new Set(BIP39_ENGLISH);
var testCards;
var testCardNumbers = () => testCards ??= new Set(Object.values(TEST_CARDS).flat());
var CARD_NUMBER = /(?<![0-9A-Za-z_.])[0-9]{13,19}(?![0-9A-Za-z_])(?!\.[0-9])|(?<![0-9A-Za-z_.])(?<![0-9]{4}[ /-])(?<![0-9]{4}  )(?:[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){3}(?:[ /-]| {2})[0-9]{3}|[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){2}(?:[ /-]| {2})[0-9]{1,7}|[0-9]{4}(?:[ /-]| {2})[0-9]{6}(?:[ /-]| {2})[0-9]{4,5})(?![0-9A-Za-z_])(?!\.[0-9])(?!(?:[ /-]| {2})[0-9]{4}(?![0-9]))/g;
var CARD_WORD = /(?<![A-Za-z0-9])(?:(?:bank|credit|debit|prepaid)?cards?|cc|visa|master[ \t-]?card|amex|american[ \t]express|discover|jcb|diners|maestro|union[ \t-]?pay|cvv2?|cvc2?|pan|exp(?:iry|ires|iration)?)(?![A-Za-z0-9])|卡|カード/i;
var ALWAYS_CARD = /* @__PURE__ */ new Set([15, 16, 19]);
function luhn(digits) {
  let total = 0;
  for (let i = digits.length - 1, at = 0; i >= 0; i--, at++) {
    let value = digits.charCodeAt(i) - 48;
    if (at % 2 === 1) value = value > 4 ? value * 2 - 9 : value * 2;
    total += value;
  }
  return total % 10 === 0;
}
function issuer(digits) {
  const size2 = digits.length;
  const two = Number(digits.slice(0, 2));
  const three = Number(digits.slice(0, 3));
  const four = Number(digits.slice(0, 4));
  if (digits[0] === "4") return size2 === 13 || size2 === 16 || size2 === 19;
  if (two >= 51 && two <= 55 || four >= 2221 && four <= 2720) return size2 === 16;
  if (two === 34 || two === 37) return size2 === 15;
  if (digits.startsWith("6011") || three >= 644 && three <= 649 || two === 62 || two === 65) return size2 >= 16 && size2 <= 19;
  if (four >= 3528 && four <= 3589) return size2 >= 16 && size2 <= 19;
  if (two === 36) return size2 === 14;
  if (three >= 300 && three <= 305 || four === 3095 || two === 38 || two === 39) return size2 >= 14 && size2 <= 19;
  if ([50, 56, 57, 58, 63, 67].includes(two)) return size2 >= 13 && size2 <= 19;
  return false;
}
function* cardMatches(view) {
  let worded;
  for (const hit of view.matchAll(CARD_NUMBER)) {
    const digits = hit[0].replace(/[ /-]/g, "");
    const numbers = hit[0].length - digits.length === 4 ? [digits, digits.slice(0, 16)] : [digits];
    for (const number of numbers) {
      if (!issuer(number) || !luhn(number)) continue;
      if (testCardNumbers().has(number) || number.length === 18 && residentId(number)) break;
      if (!ALWAYS_CARD.has(number.length) && !(worded ??= CARD_WORD.test(view))) continue;
      yield { start: hit.index, end: hit.index + hit[0].length, number };
      break;
    }
  }
}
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
var LETTER_RUN = /[A-Za-z]+/g;
var RUN_GAP = /^(?:(?:[\t\n\v\f\r ,;|+\x22\x27()\[\]{}-]|[0-9][.:]?)*)$/;
var LOWER = /^[a-z]+$/;
var UPPER = /^[A-Z]+$/;
var CAPITALIZED = /^[A-Z][a-z]+$/;
var PROSE_WORDS = new Set("about above across again all almost alone already also always among another any around away because before behind below between can come during either else enough few file find first give good great have into just keep know like little long make more much must need never next now off often old once one only other over own people place put rather right same say since soon still such sure that then there they thing this time two under until upon use very want way what when where will you".split(" "));
function phraseWords(words, labeled) {
  if (new Set(words).size < 8) return false;
  return labeled || words.filter((word) => PROSE_WORDS.has(word)).length <= 4;
}
function caseOf(word) {
  if (LOWER.test(word)) return "lower";
  if (UPPER.test(word)) return "upper";
  return CAPITALIZED.test(word) ? "title" : "";
}
function* bip39Spans(view, least = 12) {
  const words = bip39Words();
  const row = [];
  let wordCase = "";
  let start = 0;
  let end = 0;
  let accepted = false;
  for (const run of view.matchAll(LETTER_RUN)) {
    const word = run[0];
    const lower = word.length <= 8 ? word.toLowerCase() : "";
    const kind = words.has(lower) ? caseOf(word) : "";
    const sameCase = kind === wordCase || wordCase === "first" && (kind === "lower" || kind === "title");
    if (kind && row.length > 0 && sameCase && run.index - end <= 16 && RUN_GAP.test(view.slice(end, run.index))) {
      wordCase = kind;
    } else {
      if (accepted) yield { start, end };
      accepted = false;
      row.length = 0;
      if (!kind) continue;
      start = run.index;
      wordCase = kind === "title" ? "first" : kind;
    }
    end = run.index + word.length;
    if (!accepted) {
      if (row.length === least) row.shift();
      row.push(lower);
      accepted = row.length === least && phraseWords(row, false);
    }
  }
  if (accepted) yield { start, end };
}
var LABEL_KEY = /(?<![A-Za-z0-9])(?:private[ \t_-]?key|priv(?:[ \t_-]?key)?|wallet[ \t_-]key|secret[ \t_-]key|(?:signer|signing|metamask|eth|ethereum|solana|account)[ \t_-]?key|key[ \t_-]?pair)(?![A-Za-z0-9])|私钥|私鑰|秘密鍵/gi;
var KEY_HEX = /(?:0x)?[0-9A-Fa-f]{64}(?![0-9A-Za-z_])/y;
var KEY_BYTES = /\[(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){31}(?:(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){32})?[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4}\]/y;
var WALLET_KEY = /(?<![A-Za-z0-9])(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51}|[xyzt]prv[1-9A-HJ-NP-Za-km-z]{106,107})(?![A-Za-z0-9])/g;
var LABEL_PHRASE = /(?<![A-Za-z0-9])(?:seed(?:[ \t-]?(?:phrase|words?))?|(?:secret[ \t-])?recovery[ \t-](?:phrase|words|seed)|backup[ \t-](?:phrase|seed|words)|mnemonic(?:[ \t-](?:phrase|words|seed))?|(?:wallet|ledger|trezor)[ \t-](?:seed|words|phrase))(?![A-Za-z0-9])|助记词|助記詞|种子词|種子詞|恢复短语|恢復短語/gi;
var PHRASE_GAP = /(?:[\t\n\v\f\r ,;|+\x22\x27()\[\]{}-]|[0-9]{1,2}[.):]?){1,12}/y;
var PHRASE_WORD = /[A-Za-z]{3,8}(?![A-Za-z0-9])|[\u4e00-\u9fff](?![\u4e00-\u9fff])/y;
var EXPLICIT = /[\x22\x27*_`]{0,3}(?:[ \t]{0,8}(?:->|=>|\u2192|[:=|>#]|就?是|为|為|は)|[ \t]{1,8}(?:is|was|are)(?:[ \t]{0,8}:)?(?=[ \t])|[ \t]{1,8}-(?=[ \t]))(?:[ \t]{0,8}[\x22\x27*_`#(]{1,3}){0,2}[ \t]{0,8}/iy;
var IMPLICIT = /[ \t]{0,3}\(?/y;
var FOR_WORDS = /[ \t]+(?:for|to|of|on|at|in)(?:[ \t]+[A-Za-z0-9\x27\u2019-]{1,24}){1,4}?(?=[ \t]*(?:[:=]|(?:is|was)[ \t]))/iy;
function matchAt(pattern, text2, at) {
  pattern.lastIndex = at;
  return pattern.exec(text2);
}
function afterLabel(view, end) {
  let explicit = matchAt(EXPLICIT, view, end);
  if (explicit !== null) return [end + explicit[0].length, true];
  const words = matchAt(FOR_WORDS, view, end);
  if (words !== null) {
    const from = end + words[0].length;
    explicit = matchAt(EXPLICIT, view, from);
    if (explicit !== null) return [from + explicit[0].length, true];
  }
  return [end + (matchAt(IMPLICIT, view, end)?.[0].length ?? 0), false];
}
function privateKeyAt(view, start) {
  const key = matchAt(KEY_HEX, view, start) ?? matchAt(KEY_BYTES, view, start);
  if (key) return { start, end: start + key[0].length };
}
function seedPhraseAt(view, at) {
  const words = bip39Words();
  const found = [];
  let misses = 0;
  let start = at;
  let end = at;
  while (true) {
    const gap = matchAt(PHRASE_GAP, view, at);
    if (gap !== null) at += gap[0].length;
    else if (found.length > 0) break;
    const word = matchAt(PHRASE_WORD, view, at);
    if (word === null) break;
    const text2 = word[0].toLowerCase();
    if (text2.charCodeAt(0) < 19968 && !words.has(text2) && (++misses > 1 || found.length >= 12)) break;
    if (!found.length) start = at;
    found.push(text2);
    at += word[0].length;
    end = at;
    if (found.length === 12 && !phraseWords(found, true)) return;
  }
  if (found.length >= 12) return { start, end };
}
function valueSpans(text2) {
  if (text2.length < 13) return [];
  const view = valueView(text2);
  const spans = [...bip39Spans(view)];
  if (/[0-9]/.test(view)) {
    for (const { start, end } of cardMatches(view)) spans.push({ start, end });
  }
  for (const hit of view.matchAll(WALLET_KEY)) {
    if (looksRandom(hit[0])) spans.push({ start: hit.index, end: hit.index + hit[0].length });
  }
  for (const label of view.matchAll(LABEL_KEY)) {
    const [at] = afterLabel(view, label.index + label[0].length);
    const span = privateKeyAt(view, at);
    if (span) spans.push(span);
  }
  let previousEnd = 0;
  for (const label of view.replace(/_/g, " ").matchAll(LABEL_PHRASE)) {
    if (label.index < previousEnd) continue;
    const [at] = afterLabel(view, label.index + label[0].length);
    const span = seedPhraseAt(view, at);
    if (span) {
      spans.push(span);
      previousEnd = span.end;
    }
  }
  return spans;
}

// ../kite/hooks/credentials.ts
var ENV_REFERENCE = /^(?:process\.env\.[A-Za-z_$][A-Za-z0-9_$]*|os\.environ\[[^\]]+\]|env\.[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/;
var KEYCHAIN_MARKER = /\[secret ([A-Za-z0-9][A-Za-z0-9._-]{0,63})-(?:anthropic|aws|card|card-code|github|gitlab|google|npm|openai|openrouter|password|pin|private-key|security-answer|seed-phrase|slack|slack-webhook|stripe|token)-[0-9a-f]{4} in the system keychain\]/y;
function isKeychainName(value) {
  if (typeof value !== "string" || value.length > 96) return false;
  const marker = `[secret ${value} in the system keychain]`;
  const match = matchAt(KEYCHAIN_MARKER, marker, 0);
  const agent = match?.[1];
  return match?.[0] === marker && !!agent && !hasKey(value) && !hasKey(agent) && !valueSpans(agent).length;
}
function isReference(value) {
  return PLACEHOLDER.test(value) || ENV_REFERENCE.test(value) || matchAt(KEYCHAIN_MARKER, value, 0)?.[0] === value;
}
function hasStrongPart(name) {
  const part = new RegExp(SECRET_NAME, "iy");
  for (let start = 0; start < name.length; start++) {
    part.lastIndex = start;
    const found = part.exec(name)?.[0].replace(/^[_-]|[_-]$/g, "");
    if (found === void 0 || found === "key" || found === "dsn" || found === "pass" && name === "pass") continue;
    return true;
  }
  return false;
}
function credentialValue(name, value) {
  if (isReference(value)) return false;
  return hasStrongPart(snake(name)) || looksRandom(value) && Object.values(classes(value)).filter(Boolean).length >= 2;
}
var COLOUR = /(?:\x1b\[|\x9b)[0-9;:]*[mK]/g;
var LABEL = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,80})\1[ \t]*[:=][ \t]*/g;
var QUOTED = /"((?:[^"\\\r\n]|\\.)*)"|'((?:[^'\\\r\n]|\\.)*)'/y;
var DOUBLE_HEADER = /(?:[^"\\\r\n]|\\.)+/y;
var SINGLE_HEADER = /(?:[^'\\\r\n]|\\.)+/y;
var BARE = /[^\s"'\x60(){}\[\];,]+/y;
var PARAMETER = /[^\s&#"'\x60(){}\[\];,]+/y;
var AUTH = /\bAuthorization["']?[ \t]*:[ \t]*["']?(?:Bearer|Basic|token)[ \t]+([^\s"'\x60,;)\[\]}]{4,})/gi;
var AUTH_VALUE = /^[ \t]*(?:Bearer|Basic|token)[ \t]+([^\s"'\x60,;)\[\]}]{4,})/gi;
var SCHEME = /\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{12,})/gi;
var JWT = /(?<![a-zA-Z0-9_-])(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
var TEST_KEY = /^(?:sk|rk|pk)_test_[a-zA-Z0-9_-]+$/;
var MASKED = /^\[secret(?: [^\]]*)?\]$/;
var METADATA = /(?:^|[_-])token[_-](?:count|type|length|limit|usage|budget|index|offset|expires_in)$/i;
var CONNECTION = /^[a-z][a-z0-9+.-]{0,15}:\/\//i;
var USERINFO = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/[^\s:@/]{0,256}:([^\s@/]{3,256})@/gi;
var NAME = /^[A-Za-z_][A-Za-z0-9_.-]{1,80}$/;
var DIGEST = /^(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{96}|[a-f0-9]{128}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|sha(?:1|256|384|512)[-:][a-z0-9+/]+=*)$/i;
function connection(name, value) {
  return /(?:database[_-]?url|dsn)$/i.test(name) && CONNECTION.test(value);
}
function assigned(name, value) {
  if (value.length < 4 || NOT_A_VALUE.test(value) || MASKED.test(value)) return false;
  if (!NAME.test(name)) return false;
  const normalized = snake(name);
  if (!secretName.test(normalized) || METADATA.test(normalized)) return false;
  if (TEST_KEY.test(value) || connection(name, value)) return false;
  if (DIGEST.test(value) && (!hasStrongPart(normalized) || /(?:hash|digest|integrity|sha|id)$/i.test(name))) return false;
  if (testCardNumbers().has(value.replace(/[ /-]/g, ""))) return false;
  if (name === "KEY" && /[0-9]/.test(value) && /[a-z]/i.test(value)) return !isReference(value);
  return credentialValue(name, value);
}
function credentialSpans(text2, field) {
  if (field && assigned(field, text2)) return [{ start: 0, end: text2.length, name: field }];
  const spans = [];
  pemSpans(text2, spans, true);
  for (const { re, check } of PATTERNS) {
    for (const hit of text2.matchAll(re)) {
      const key = hit[1];
      const end = hit.index + hit[0].length;
      if (check(key)) spans.push({ start: end - key.length, end });
    }
  }
  const header = field?.toLowerCase() === "authorization" ? AUTH_VALUE : AUTH;
  for (const pattern of [header, SCHEME, USERINFO, JWT]) {
    for (const hit of text2.matchAll(pattern)) {
      const value = hit[1];
      if (pattern === SCHEME && /^[A-Z]?[a-z]+$/.test(value)) continue;
      if (pattern !== JWT && (NOT_A_VALUE.test(value) || isReference(value) || TEST_KEY.test(value) || MASKED.test(value))) continue;
      const end = hit.index + hit[0].length - (pattern === USERINFO ? 1 : 0);
      spans.push({ start: end - value.length, end });
    }
  }
  const labels = new RegExp(LABEL);
  let label;
  while (label = labels.exec(text2)) {
    const name = label[2];
    if (!secretName.test(snake(name))) continue;
    let start = labels.lastIndex;
    const quoted = matchAt(QUOTED, text2, start);
    const before = label[1] ? void 0 : text2[label.index - 1];
    const parameter = before === "?" || before === "&";
    const bare = parameter ? PARAMETER : before === '"' ? DOUBLE_HEADER : before === "'" ? SINGLE_HEADER : BARE;
    const value = quoted ? quoted[1] ?? quoted[2] : matchAt(bare, text2, start)?.[0];
    if (!value || connection(name, value)) continue;
    if (quoted) start++;
    labels.lastIndex = start + value.length;
    if (!quoted && bare === BARE && /^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$]/.test(value) && !/[0-9]/.test(value)) continue;
    if (assigned(name, value)) spans.push({ start, end: labels.lastIndex, name, nameStart: label.index + label[1].length });
  }
  return spans;
}

// ../kite/hooks/writes.ts
var MAX_PLACEHOLDERS = 3;
var REFUSALS = /* @__PURE__ */ new Map([
  ["secret", ["Secret refused", "secret refused"]],
  ["forgotten", ["Forgotten text cannot be saved again", "blocked (forgotten text)"]],
  ["read_only", ["Read-only target", "read-only"]],
  ["invalid", ["Invalid draft", "invalid"]],
  ["policy", ["Refused by policy", "refused by policy"]],
  ["never", ["Refused by policy", "refused by policy"]]
]);
function isCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function size(value) {
  return Array.isArray(value) ? value.length : 0;
}
function amount(n, noun, action) {
  return `${n} ${noun}${n === 1 ? "" : "s"} ${action}`;
}
function storedTitle(item) {
  const { title } = item;
  if (item.held || item.action !== void 0 && item.action !== "share" || typeof title !== "string") return;
  const plain = title.replace(COLOUR, "");
  if (credentialSpans(plain).length || valueSpans(plain).length) return;
  return oneLine(plain.split(/[\n\r\u2028\u2029]/, 1)[0], 80) || void 0;
}
function remember(result) {
  const { stored, refused } = result;
  if (!Array.isArray(stored) || !stored.every(isRecord) || !Array.isArray(refused) || !refused.every(isRecord)) return;
  const lines = [];
  const placeholders = [];
  const totals = { new: 0, "already stored": 0, merged: 0, superseded: 0 };
  const singleRevision = stored.length === 1 ? size(result.superseded) : 0;
  for (const item of stored) {
    const older = isCount(item.superseded) ? item.superseded : singleRevision;
    let status;
    let fallback;
    if (older) {
      totals.superseded += older;
      const verb = item.merged === true ? "Merged and superseded" : "Superseded";
      status = "superseded";
      fallback = older === 1 ? `${verb} an older note` : `${verb} ${older} older notes`;
    } else if (item.merged === true) {
      status = "merged";
      fallback = "Merged with another writer's note";
    } else if (item.existing === true) {
      totals["already stored"]++;
      status = "already stored";
      fallback = "Already stored";
    } else {
      totals.new++;
      status = "new";
      fallback = "New note";
    }
    if (item.merged === true) totals.merged++;
    const title = storedTitle(item);
    let name = title ?? fallback;
    if (Array.isArray(item.placeholders)) {
      const names = item.placeholders.slice(0, MAX_PLACEHOLDERS).filter(isKeychainName);
      if (names.length) {
        name += ` \xB7 Keychain (${names.join(", ")})`;
        placeholders.push(...names);
      }
    }
    lines.push(title ? { name, status } : { name });
  }
  const parts = Object.entries(totals).filter(([, n]) => n).map(([label, n]) => `${n} ${label}`);
  const reasons = /* @__PURE__ */ new Map();
  for (const row of refused) {
    const code = typeof row.code === "string" ? row.code : "";
    const [held, label] = REFUSALS.get(code) ?? ["Draft refused", "refused"];
    lines.push({ held });
    reasons.set(label, (reasons.get(label) ?? 0) + 1);
  }
  for (const [label, n] of reasons) {
    parts.push(label === "secret refused" ? amount(n, "secret", "refused") : `${n} ${label}`);
  }
  const missing = size(result.not_found);
  if (missing) {
    const held = amount(missing, "target", "not found");
    lines.push({ held });
    parts.push(held);
  }
  if (lines.length) return { lines, summary: parts.join(", "), placeholders };
}
function writeResult(tool, text2) {
  const result = sharedResult(text2);
  if (!result) return;
  if (tool === "mcp__kite_memory__remember") return remember(result);
  const lines = [];
  if (tool === "mcp__kite_memory__remember_conversation") {
    if (!isRecord(result.screened)) return;
    const { values, private_sentences: local } = result.screened;
    if (!isCount(values) || !isCount(local)) return;
    if (isCount(result.facts)) lines.push({ name: amount(result.facts, "fact", "extracted") });
    const replaced = amount(values, "value", values === 1 ? "replaced by a placeholder" : "replaced by placeholders");
    const kept = amount(local, "sentence", "kept locally");
    lines.push(values ? { held: replaced } : { name: replaced }, local ? { held: kept } : { name: kept });
  } else if (tool === "mcp__kite_memory__forget") {
    if (!Array.isArray(result.forgot)) return;
    lines.push({ name: amount(result.forgot.length, "note", "removed") });
    lines.push({ name: `${size(result.withdrawn)} of the agent's sources withdrawn` });
    const readOnly = size(result.read_only);
    const missing = size(result.not_found);
    if (readOnly) lines.push({ held: `${readOnly} read-only` });
    if (missing) lines.push({ held: `${missing} not found` });
  } else return;
  return { lines, summary: lines.map((line) => line.name ?? line.held).join(", ") };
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
  const text2 = failed ? void 0 : responseText(event.tool_response);
  return { tool, op, session: event.session_id, id: event.tool_use_id, failed, text: text2 };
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
function writeNotice(result) {
  if (!result) return "KITE: Write result unavailable.";
  const totals = `KITE: ${result.summary}.`;
  const names = result.placeholders ?? [];
  let notice2 = totals;
  for (let n = 1; n <= names.length; n++) {
    const more = n < names.length ? `, +${names.length - n} more` : "";
    const full = `${totals} Keychain (${names.slice(0, n).join(", ")}${more}).`;
    if (full.length > NOTICE_LIMIT) break;
    notice2 = full;
  }
  return notice2;
}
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
  if (call.op !== "read") {
    if (call.failed) return "KITE: Call failed.";
    return writeNotice(writeResult(call.tool, call.text));
  }
  if (call.failed) return "KITE: Call failed. No notes returned.";
  return memoryNotice(call.text ? memoryItems(call.tool, call.text, void 0, noteClasses()) : []);
}
process.stdout.on("error", () => {
});
var message = await notice().catch(() => void 0);
if (message) process.stdout.write(JSON.stringify({ systemMessage: message }) + "\n");
