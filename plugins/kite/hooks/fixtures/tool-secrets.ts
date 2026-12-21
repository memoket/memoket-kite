type Case = [before: string, parts: string[], after: string, name?: string]

export const toolSecrets: { mask: Case[]; keep: string[] } = {
  "mask": [
    ["📦 VOICEPRINT_MODEL_API_KEY=", ["sk-ant-api03-", "J_QyFlWyI-fjL_iitSFYFS4VhGwhgcUYyIVQFXJBg2M_Jpb5VE4i2T0uS14WaVBbSgvLmghkO7NfwKlY"], "\n", "VOICEPRINT_MODEL_API_KEY"],
    ["🔑 ", ["sk-proj-", "eeakkyeU5WmHteKd5B_N4pq8ePHmUbkveoCkzc4XF6mDEyMfei2W5JTfBy1WRI6b"], "."],
    ["", ["sk-or-v1-", "adc9ed217aa010d16e1aa443e6ebe4b7646f97f4804d93c8953eda2cbcb7d0d7"], ""],
    ["", ["ghp_", "w7a5NUQnjhcH8e9ZHdkFbcE9nFm8VLqrExgz"], ""],
    ["", ["github_pat_", "jVOGioKeJ1PocSiRNMk4FZlDm0xZr3g7MmQwWX2zChb2xUvf0AGlgxNphd4eD8Sj8rPYXylffJWtReHDM3"], ""],
    ["", ["AKIA", "D6BR35XJ5DZ4DTLM"], ""],
    ["", ["xoxb-", "dFQGEQYCZUI8Bb8XbI7kNwYlN5aoCEHv89LOH7lyamGrCsuq"], ""],
    ["", ["AIza", "Orz51_OM0jaZdOyOYiW-T5fbecshIgOsUgX"], ""],
    ["", ["sk_live_", "mIx2FavL135IkDy04gY02LkC263J74c4"], ""],
    ["", ["glpat-", "EV2qZDjOczm0UNqLAr2M"], ""],
    ["", ["npm_", "5ZwEiiBhh38RweMGi3kQ5qK7U6fFiaAVyziE"], ""],
    ["KEY=", ["TnS2guu6bv9hE2LnAOPQE5pwZIMMuPtl8x01sqFV"], "", "KEY"],
    ["export DB_PASSWORD=\"", ["blue sky 🌊"], "\"", "DB_PASSWORD"],
    ["\"password: ", ["blue sky"], "\"", "password"],
    ["Authorization: Bearer ", ["TnS2guu6bv9hE2LnAOPQE5pwZIMMuPtl8x01sqFV"], ""],
    ["postgres://user:", ["grocery98"], "@db.example.test"],
    ["ACCESS_TOKEN=", ["4af228414af228414af228414af22841"], "", "ACCESS_TOKEN"],
    ["password: ", ["hunter22"], "", "password"],
    ["{\"clientSecret\":\"", ["violet\\u0020sky"], "\"}", "clientSecret"],
    ["    access_token: ", ["A1xyz987"], "\n    name: demo", "access_token"],
    ["-----BEGIN PRIVATE KEY-----\n", ["TnS2guu6bv9hE2LnAOPQE5pwZIMMuPtl8x01sqFV\nw7a5NUQnjhcH8e9ZHdkFbcE9nFm8VLqrExgz"], "\n-----END PRIVATE KEY-----"],
    ["", ["legal winner thank year wave sausage worth useful legal winner thank yellow"], "."],
    ["private key: ", ["0x", "4af228414af228414af228414af228414af228414af228414af228414af22841"], ""],
    ["recovery phrase: ", ["legal winner thank year wave sausage worth useful legal winner thank yellow ", "legal winner thank year wave sausage worth useful legal winner thank yellow"], ""],
    ["card ", ["4539 1488 0343 6467"], ""]
  ],
  "keep": [
    "API_KEY=${API_KEY}",
    "OPENAI_API_KEY=your_api_key",
    "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
    "export TOKEN=sample-token-12345",
    "cache_key=created_at",
    "4679c7d0-0900-4d20-a8af-23b861884372",
    "commit b3127fc1c5dd4529c71fd72859b6313b74bd3e54",
    "adc9ed217aa010d16e1aa443e6ebe4b7646f97f4804d93c8953eda2cbcb7d0d7",
    "sha512-Gf2YFqS3v2+3Kah7iwtKhZyZ06pEmAeyYwU1yWRPP6p7zGA7YngBb0kCg3/",
    "TnS2guu6bv9hE2LnAOPQE5pwZIMMuPtl8x01sqFV",
    "Stripe test card 4242 4242 4242 4242",
    "card 4539 1488 0343 6468",
    "My salary is $115000. My doctor called on Tuesday."
  ]
}
