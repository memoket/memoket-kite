import { toolSecrets } from './tool-secrets'

const provider = (prefix: string) => toolSecrets.mask.find(([, parts]) => parts[0] === prefix)![1].join('')
const awsSecret = toolSecrets.mask.find(([before]) => before === 'KEY=')![1].join('')
const token = 'Sunfish93!'
const stripeTest = 'sk_test_' + 'mIx2FavL135IkDy04gY02LkC263J74c4'
const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmaXh0dXJlIn0', 'mIx2FavL135IkDy04gY02LkC263J74c4'].join('.')
const words = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
export const pemStart = '-----BEGIN RSA PRIVATE KEY-----\r\n'
export const pemEnd = '\r\n-----END RSA PRIVATE KEY-----'
export const pemBody = toolSecrets.mask.find(([prefix]) => prefix.includes('BEGIN PRIVATE KEY'))![1].join('').replace('\n', '\r\n')
const sha = 'b3127fc1c5dd4529c71fd72859b6313b74bd3e54'
const fixture = 'Rm94ZXMgYXQgdGhlIGVkZ2Ugb2YgdGhlIGxha2UuCg=='

export const examples: [label: string, input: string, masked?: string][] = [
  ['bare env', 'API_KEY=rose91green', 'API_KEY=[secret API_KEY]'],
  ['quoted export', 'export DB_PASSWORD="blue sky"\r\n', 'export DB_PASSWORD="[secret DB_PASSWORD]"\r\n'],
  ['single quotes', "TOKEN='ice&blue4'", "TOKEN='[secret TOKEN]'"],
  ['bare punctuation', 'DB_PASSWORD=ice&blue4', 'DB_PASSWORD=[secret DB_PASSWORD]'],
  ['password contains value', 'password=pass', 'password=[secret password]'],
  ['JSON', '{"apiKey":"Sunfish93!","keep":1}', '{"apiKey":"[secret apiKey]","keep":1}'],
  ['YAML', '  client_secret: ocean82 # keep', '  client_secret: [secret client_secret] # keep'],
  ['Bearer', 'Authorization: Bearer ' + token, 'Authorization: Bearer [secret]'],
  ['JSON header', '{"Authorization":"Bearer rose91green"}', '{"Authorization":"Bearer [secret]"}'],
  ['Bearer long', 'Authorization: Bearer QjySn5_aC7-yvBs1', 'Authorization: Bearer [secret]'],
  ['query', 'https://api.test/v1?api_key=xr81a&token=abc%2Bxy&lang=en#top',
    'https://api.test/v1?api_key=[secret api_key]&token=[secret token]&lang=en#top'],
  ['query example host', 'https://example.org/?token=red42&return=example', 'https://example.org/?token=[secret token]&return=example'],
  ['database', 'postgres://user:pass@host/db', 'postgres://user:[secret]@host/db'],
  ['database env', 'DATABASE_URL=postgres://user:pass@host/db', 'DATABASE_URL=postgres://user:[secret]@host/db'],
  ['database query', 'DATABASE_URL=postgres://user:pass@host/db?token=red42', 'DATABASE_URL=postgres://user:[secret]@host/db?token=[secret token]'],
  ['AWS pair', 'AWS_ACCESS_KEY_ID=' + provider('AKIA') + '\nAWS_SECRET_ACCESS_KEY=' + awsSecret,
    'AWS_ACCESS_KEY_ID=[secret AWS_ACCESS_KEY_ID]\nAWS_SECRET_ACCESS_KEY=[secret AWS_SECRET_ACCESS_KEY]'],
  ...['ghp_', 'github_pat_', 'xoxb-', 'sk_live_', 'sk-proj-', 'sk-ant-api03-'].map((prefix): [string, string, string] =>
    [prefix, provider(prefix), '[secret]']),
  ['JWT', 'session ' + jwt + '.', 'session [secret].'],
  ['PEM', pemStart + (pemBody + '\r\n').repeat(48) + pemBody + pemEnd, pemStart + '[secret]' + pemEnd],
  ['seed', 'recovery phrase: ' + words, 'recovery phrase: [secret]'],
  ['card', 'card 4539 1488 0343 6467', 'card [secret]'],
  ['ANSI label', '\x1b[31mAPI_KEY\x1b[0m=' + token, '\x1b[31mAPI_KEY\x1b[0m=[secret API_KEY]'],
  ['ANSI value', 'TOKEN=\x1b[32m' + token + '\x1b[0m', 'TOKEN=\x1b[32m[secret TOKEN]\x1b[0m'],
  ['ANSI provider', '\x1b[1;31m' + provider('ghp_') + '\x1b[0m', '\x1b[1;31m[secret]\x1b[0m'],
  ['git', 'commit ' + sha],
  ['UUID', 'key=4679c7d0-0900-4d20-a8af-23b861884372'],
  ['integrity', 'integrity: sha256-' + fixture + '\nsha512-' + fixture],
  ['lockfile', 'cache_key=' + sha + '\ntoken_hash=' + sha],
  ['base64', 'data: ' + fixture],
  ['AWS example', 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE'],
  ['OpenAI example', 'OPENAI_API_KEY=sk-' + 'aCq9H7Sbn0I1kYBlaQ7ydKJ4cEXAMPLE'],
  ['template', 'API_KEY=your-api-key-here'],
  ['Stripe test', 'STRIPE_SECRET_KEY=' + stripeTest],
  ['Stripe test auth', 'Authorization: Bearer ' + stripeTest],
  ['test cards', 'card 4242 4242 4242 4242, 4111111111111111'],
  ['KITE', 'TOKEN=[secret TOKEN]\npassword: [secret]\nAPI_KEY=[secret bot-openai-f3b7 in the system keychain]'],
  ['ordinary prose', 'Basic configuration and authentication'],
  ['metadata', 'token_count=4096\ntoken_type=Bearer'],
]
