"""Recognize the same classes as the plugin using label, content and note boundaries."""

from __future__ import annotations

import functools
import re
from bisect import bisect_left, bisect_right
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Literal

from memoket_kite.governance import semantic as local_semantic
from memoket_kite.governance._jstext import (
    SPACE,
    SPACE_CHARS,
    SPACE_SET,
    from_utf16_view,
    js_trim,
    utf16_view,
)
from memoket_kite.governance.policy import default_policy
from memoket_kite.governance.secrets import holds_note_secret, holds_secret
from memoket_kite.governance.values import CARD_NUMBER as _CARD_NUMBER
from memoket_kite.governance.values import SQL_INSERT as _SQL_INSERT
from memoket_kite.governance.values import TEST_CONTEXT as _TEST_CONTEXT
from memoket_kite.governance.values import VALUE_CHARS as _VALUE_CHARS
from memoket_kite.governance.values import (
    example_iban_spans,
    financial_phrases,
    given_names,
    ibans,
    kinship,
    note_terms,
    person_rules,
    published_card_spans,
    purchase_cues,
    resident_ids,
    routing_numbers,
)

if TYPE_CHECKING:
    from memoket_kite.governance.policy import NoteCues, Policy, PolicyClass

Mode = Literal["content", "label", "note"]

LABEL_CAP = 2_000
CONTENT_CAP = 20_000
NOTE_FIELD_LIMIT = 2_000
SHORT_CONTENT = 600

# Counting stops early for speed; the cap never changes which classes are found.
_HIT_CAP = 50

# Case-sensitive terms a word list cannot express: `Dr Chen` is a doctor, `DR plan`
# is not. In notes the period in `Dr. Chen` is optional.
_TITLE_PATTERNS = {"health": re.compile(r"(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+")}
_NOTE_TITLE_PATTERNS = {"health": re.compile(r"(?<![A-Za-z0-9])Dr\.?[ \t]+[A-Z][a-z]+")}
# These labels also appear in ordinary software terms. Require a matching value.
_BANK_SHORT_NAME = (
    r"(?<![创構构新重搭组組自修扩擴内內封其提递遞转轉外成社移初高选選命集当當空心手家打员員施加美分"
    r"完开開务務进進发發运運流并並平可单單多每首本该該同换換整执執])(?:工|建|农|農|中|招|交)行卡"
)
_NOTE_LABELS: dict[str, tuple[tuple[re.Pattern[str], str], ...]] = {
    "money": (
        (
            re.compile(
                r"(?<![a-z0-9_-])(?:(?:bank|credit|debit|prepaid)[ \t_-]?cards?|iban|sort[ \t]+code|bsb"
                r"|401\(?k\)?|403\(?b\)?|(?:roth[ \t]+)?ira)(?![a-z0-9_-])"
                r"|银行卡|銀行卡|储蓄卡|儲蓄卡|借记卡|借記卡|卡号|卡號|"
                + _BANK_SHORT_NAME
                + r"|邮储卡|郵儲卡|银联|銀聯"
                r"|支付宝(?:账号|账户|帐号|帐户)|支付寶(?:帳號|帳戶|賬號|賬戶)"
                r"|微信(?:支付)?(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)"
                r"|(?:证券|股票)账户|(?:證券|股票)帳戶|开户行|開戶行",
                re.IGNORECASE | re.ASCII,
            ),
            "value",
        ),
        (
            re.compile(
                r"(?<![a-z0-9_-])(?:visa|master[ \t-]?card|amex|american[ \t]+express|discover[ \t]+card"
                r"|jcb|maestro|diners(?:[ \t]+club)?|union[ \t-]?pay|cards?)(?![a-z0-9_-])|カード",
                re.IGNORECASE | re.ASCII,
            ),
            "card",
        ),
        (
            re.compile(
                r"(?<![a-z0-9_-])(?:a\/c|acct(?:[ \t_-]*(?:no\.?|number|num|#))?"
                r"|account[ \t_-]*(?:no\.?|number|num|#)|card[ \t_-]*(?:no\.?|num(?:ber)?|#)"
                r"|cc[ \t_-]*(?:#|no\.?|num(?:ber)?)|checking|savings)(?:(?<=[#.])|(?![a-z0-9_-]))"
                r"|收款(?:账户|账号|帐户|帐号|帳戶|帳號)|对公(?:账户|账号)|對公(?:帳戶|帳號)"
                r"|(?:汇款|匯款|邮局|郵局)(?:账号|账户|帳號|帳戶)|口座番号|口座|普通預金|当座預金|支店|記号",
                re.IGNORECASE | re.ASCII,
            ),
            "number",
        ),
    ),
    "identity": (
        (
            re.compile(
                r"(?<![a-z0-9_-])(?:national[ \t]+insurance(?:[ \t]+(?:number|no\.?))?|ni[ \t]+number"
                r"|nhs[ \t]+(?:number|no\.?)|aadhaa?r(?:[ \t]+(?:number|no\.?|card))?"
                r"|social[ \t]+insurance[ \t]+number|tax[ \t]+file[ \t]+number|hkid|nino|itin"
                r"|dl[ \t_-]*(?:#|no\.?|number)|medicare[ \t]+(?:number|no\.?|card)"
                r"|personalausweis(?:[ \t_-]*(?:nr\.?|nummer))?|(?:my|his|her|your|their)[ \t]+social)"
                r"(?:(?<=[#.])|(?![a-z0-9_-]))"
                r"|マイナンバー|個人番号|パスポート(?:番号)?|運転免許証(?:番号)?|在留カード(?:番号)?|保険証(?:番号)?",
                re.IGNORECASE | re.ASCII,
            ),
            "value",
        ),
        (
            re.compile(
                r"(?<![A-Za-z0-9_-])(?:SIN|NI|NHS|CPF|TFN|NRIC|BSN|PESEL|DNI|NIE|NIF|CURP|EIN)(?![A-Za-z0-9_-])",
                re.ASCII,
            ),
            "value",
        ),
        (
            re.compile(
                r"(?<![a-z0-9_-])pan(?:[ \t]+(?:card|number|no\.?))?(?![a-z0-9_-])",
                re.IGNORECASE | re.ASCII,
            ),
            "pan",
        ),
        (
            re.compile(r"(?<![a-z0-9_-])my[ \t]+number(?![a-z0-9_-])", re.IGNORECASE | re.ASCII),
            "mynumber",
        ),
    ),
    "salary": (
        (
            re.compile(
                r"(?<![a-z0-9_-])(?:bonus(?:es)?|total[ \t]+comp(?:ensation)?|comp|tc|ctc"
                r"|take[ \t-]?home(?:[ \t]+pay)?|base[ \t]+(?:pay|salary)|annual[ \t]+(?:pay|income)"
                r"|(?:got|get|gets|getting|gave|a|my|pay)[ \t]+raise"
                r"|(?:hourly|daily|day|consulting|billing)[ \t]+rate"
                r"|(?:i|she|he|they)(?:[ \t]+(?:now|still|only|currently|probably))?[ \t]+"
                r"(?:earn|earns|earned|earning|make|makes|made|making)|offer(?=[ \t]*:))(?![a-z0-9_-])"
                r"|年収|月給|給料|給与|ボーナス|手取り|時給|年俸|賞与",
                re.IGNORECASE | re.ASCII,
            ),
            "amount",
        ),
    ),
}

_PRINTABLE_ASCII = re.compile(r"[\x20-\x7e]+")
# The ASCII words of a text, cut where the term regexes' edges cut them.
_TOKEN = re.compile(r"[A-Za-z0-9]+")
_LETTERS_AND_DIGITS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789")
_SPACE_RUN = re.compile(f"{SPACE}+")
_CURLY_APOSTROPHES = str.maketrans({"\u2018": "'", "\u2019": "'"})
_TERM_SPACES = re.compile(r" +")
_LABEL_TERM_SPACES = re.compile(r"(?<![ -])-*[ ][ -]*")

# Pin lowercase mappings to keep UTF-16 offsets stable across Unicode versions.
# Each run stores hexadecimal start, count, delta and step.
_FOLD_RUNS = (
    "00C0:23:32:1 00D8:7:32:1 0100:24:1:2 0132:3:1:2 0139:8:1:2 014A:23:1:2 0178:1:-121:1 "
    "0179:3:1:2 0181:1:210:1 0182:2:1:2 0186:1:206:1 0187:1:1:1 0189:2:205:1 018B:1:1:1 "
    "018E:1:79:1 018F:1:202:1 0190:1:203:1 0191:1:1:1 0193:1:205:1 0194:1:207:1 "
    "0196:1:211:1 0197:1:209:1 0198:1:1:1 019C:1:211:1 019D:1:213:1 019F:1:214:1 "
    "01A0:3:1:2 01A6:1:218:1 01A7:1:1:1 01A9:1:218:1 01AC:1:1:1 01AE:1:218:1 01AF:1:1:1 "
    "01B1:2:217:1 01B3:2:1:2 01B7:1:219:1 01B8:1:1:1 01BC:1:1:1 01C4:1:2:1 01C5:1:1:1 "
    "01C7:1:2:1 01C8:1:1:1 01CA:1:2:1 01CB:9:1:2 01DE:9:1:2 01F1:1:2:1 01F2:2:1:2 "
    "01F6:1:-97:1 01F7:1:-56:1 01F8:20:1:2 0220:1:-130:1 0222:9:1:2 023A:1:10795:1 "
    "023B:1:1:1 023D:1:-163:1 023E:1:10792:1 0241:1:1:1 0243:1:-195:1 0244:1:69:1 "
    "0245:1:71:1 0246:5:1:2 0370:2:1:2 0376:1:1:1 037F:1:116:1 0386:1:38:1 0388:3:37:1 "
    "038C:1:64:1 038E:2:63:1 0391:17:32:1 03A3:9:32:1 03CF:1:8:1 03D8:12:1:2 03F4:1:-60:1 "
    "03F7:1:1:1 03F9:1:-7:1 03FA:1:1:1 03FD:3:-130:1 0400:16:80:1 0410:32:32:1 "
    "0460:17:1:2 048A:27:1:2 04C0:1:15:1 04C1:7:1:2 04D0:48:1:2 0531:38:48:1 1E00:75:1:2 "
    "1E9E:1:-7615:1 1EA0:48:1:2 FF21:26:32:1"
)


def _fold_table(ascii: bool) -> dict[int, int]:
    table = {code: code + 32 for code in range(0x41, 0x5B)} if ascii else {}
    for run in _FOLD_RUNS.split():
        start, count, delta, step = run.split(":")
        code = int(start, 16)
        for _ in range(int(count)):
            table[code] = code + int(delta)
            code += int(step)
    return table


_TERM_FOLD = _fold_table(ascii=True)
# Titles and given names rely on ASCII capitals.
_TEXT_FOLD = _fold_table(ascii=False)

_QUOTED_CODE = re.compile(r"```[\s\S]*?```|`[^`\n\r\u2028\u2029]*`")
_ASCII_RUN = re.compile(r"[!-~]+")
_CJK_PATH = re.compile(
    r"(?<![A-Za-z0-9_])(?:[a-zA-Z]:)?[\/\\](?:[A-Za-z0-9_.-]{1,64}[\/\\]){1,8}"
    r"[\u3400-\u9fff][\u3400-\u9fffA-Za-z0-9_.\/\\-]*"
)
_CODE_MARK = re.compile(r"[.\\/@(]")
_CODE_SHAPE = re.compile(
    r":\/\/|\\|(?<![A-Za-z0-9_])\/[A-Za-z0-9_.~-]"
    r"|(?<![0-9])\/[^/]*\/|\/[0-9]*[^0-9/][^/]*\/|\/[0-9]+\/(?![0-9])"
    r"|[A-Za-z0-9_]\.[A-Za-z_][A-Za-z0-9_]"
)
_CALL = re.compile(r"[A-Za-z0-9_]\((?![0-9]|s\))")
# A parenthetical description such as `MRI(brain)` can resemble a function call.
_DESCRIPTION = re.compile(
    r"\((?![^)]{0,40}[a-z][A-Z])[A-Za-z\u3400-\u9fff](?:[A-Za-z0-9\u3400-\u9fff '&/+.-]|, ){0,39}\)"
)
_RUN_START = "<([{'\"*@"
_CODE_TAIL = ".,;:!?"
_RUN_END = ".,;:!?)]}'\"*>"
_DOCUMENT_FILE = re.compile(
    r"(?<=[A-Za-z0-9_)\]-])\.(?:pdf|docx?|odt|rtf|pages|txt|text|md|markdown|csv|tsv|xlsx?|ods"
    r"|numbers|pptx?|odp|key|jpe?g|png|gif|hei[cf]|tiff?|bmp|webp|eml|msg|mbox|vcf|ics|zip|gz"
    r"|tgz|tar|7z|rar|bz2|xz|dmg|mp3|m4a|wav|mp4|mov|epub|ofx|qfx)$",
    re.IGNORECASE | re.ASCII,
)
_SOURCE_FILE = re.compile(
    r"(?<=[A-Za-z0-9_-])\.(?:py|pyi|pyx|ipynb|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|java|kt|kts"
    r"|scala|swift|c|h|cc|cpp|cxx|hpp|cs|fs|rb|php|pl|lua|jl|dart|ex|exs|erl|hs|clj|sql|sh|bash"
    r"|zsh|ps1|bat|css|scss|sass|less|vue|svelte|proto|graphql|gql|tf|gradle|wasm|so|dll|dylib"
    r"|class|jar|prisma|sol)$",
    re.IGNORECASE | re.ASCII,
)
_DATA_FILE = re.compile(
    r"(?<=[A-Za-z0-9_-])\.(?:json|jsonl|yaml|yml|toml|ini|cfg|conf|env|lock|xml|html?|map|snap"
    r"|tmpl|j2|hbs|ejs)$",
    re.IGNORECASE | re.ASCII,
)
_PROJECT_FILE = re.compile(
    r"(?:readme|changelog|changes|history|license|licence|copying|notice|authors|contributing"
    r"|security|code_of_conduct|todo)\.[A-Za-z]+",
    re.IGNORECASE | re.ASCII,
)
_PATH = re.compile(r"[/\\]")
_CODE_FOLDER = re.compile(
    r"(?:^|[/\\:])(?:src|lib|libs|test|tests|spec|specs|fixture|fixtures|testdata|mock|mocks"
    r"|assets|static|public|dist|build|vendor|node_modules|packages|docs|templates|examples"
    r"|scripts|migrations|seeds)(?=[/\\:]|$)",
    re.IGNORECASE | re.ASCII,
)
_PERSONAL_FOLDER = re.compile(
    r"(?:^|[/\\:])(?:personal|private|documents|desktop|downloads|pictures|photos|scans)"
    r"(?=[/\\:]|$)",
    re.IGNORECASE | re.ASCII,
)
_HOME_FOLDER = re.compile(
    r"(?:~|\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)[/\\][^/\\]+",
    re.IGNORECASE | re.ASCII,
)
_CODE_HOST = re.compile(
    r":\/\/(?:[A-Za-z0-9-]+\.)*(?:github\.com|gitlab\.com|bitbucket\.org|githubusercontent\.com)"
    r"(?![A-Za-z0-9.-])",
    re.IGNORECASE | re.ASCII,
)
_MEMBER = re.compile(
    r"(?:this|self|obj|data|user|record|row|request|response|payload|model|params)\.",
    re.IGNORECASE | re.ASCII,
)
_WEB_HOST = re.compile(
    r"(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}(?::[0-9]{1,5})?",
    re.IGNORECASE | re.ASCII,
)
_MAILBOX = re.compile(
    r"(?:mailto:)?[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}"
    r"\.[A-Za-z][A-Za-z0-9-]{1,62}",
    re.IGNORECASE | re.ASCII,
)

_SENTENCE_END = re.compile(rf"[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f]|[.!?](?={SPACE}|\Z)")
_CLAUSE_END = re.compile(
    rf"[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f\uff0c\u3001\u2013\u2014()\uff08\uff09]"
    rf"|[.!?,](?={SPACE}|\Z)|(?<={SPACE})-(?={SPACE})"
)
_NAME_POSSESSIVE = re.compile(r"(?<![A-Za-z0-9_'])[A-Z][a-z]{1,29}'s(?![A-Za-z0-9])")
_CJK_NAME_POSSESSIVE = re.compile(
    r"[王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤張劉陳楊黃趙吳孫馬羅鄭謝許韓馮鄧蕭葉蘇魏呂盧鍾譚陸賈韋鄒閆龍陶賀顧龔萬錢嚴湯]"
    r"[\u4e00-\u9fff]{1,2}的"
)
_CAPITALIZED_WORD = re.compile(r"(?<![A-Za-z0-9_'])[A-Z][a-z]{1,14}(?![A-Za-z0-9_])")
_PERSON_TITLE = re.compile(
    r"(?<![A-Za-z0-9_])(?:CEO|CTO|CFO|COO|CIO|CPO|CMO|CISO|VP|SVP|EVP|GM|PM)(?![A-Za-z0-9_])"
    r"|(?<![A-Za-z0-9_])(?:ceo|cto|cfo|coo|cio|cpo|cmo|vp|candidate|owner|customer|client|patient"
    r"|employee|colleague|coworker|co-worker|teammate|manager|intern|contractor|applicant|founder"
    r"|co-?founder|boss|director|recruiter)'s(?![A-Za-z0-9])",
    re.IGNORECASE | re.ASCII,
)
_CJK_PERSON = re.compile(
    r"[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯](?:总|總|工|经理|經理|总监|總監|老师|老師|主管|主任|老板|老闆|律师|律師|医生|醫生|博士|教授"
    r"|先生|女士|小姐|阿姨|姐|哥)"
)
# A phrase such as `medical records importer` refers to software even beside a name.
_COMPOUND_GAP = re.compile(r"[ \t_/-]*(?:[A-Za-z0-9]{1,24}[ \t_/-]+){0,2}", re.ASCII)
_FUNCTION_WORDS = frozenset(
    "a about after an and are as at be because been before but by during for from had has"
    " have he her his in into is it its my of on or our out over she since so than that the"
    " their them then they this through to until was we were when while with your".split()
)
_CJK_NAME_BEFORE = re.compile(
    r"[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯][\u4e00-\u9fff]{1,2}\Z"
)
_CJK_NICKNAME = re.compile(r"(?:[阿小老][\u3400-\u9fff]{1,2}|[A-Z][a-z]{1,29})的\Z")
_OWNED_WORD = re.compile(r"[ \t*_]{1,8}([A-Za-z]{3,30})(?![A-Za-z0-9_-])")
_RELATION_LEAD = re.compile(
    r"(?<![A-Za-z0-9_'-])(?:[Mm]y|[Yy]our|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir|[A-Z][a-z]{0,29}'s|[A-Z][a-z]{0,28}s')"
    r"[ \t]{1,8}(?:(?:little|big|older|younger|eldest|oldest|youngest|first|second|late|only|"
    r"small|whole|extended|deceased|beloved|new|ex|twin|adopted|foster)[ \t]{1,8}){0,2}\Z",
    re.ASCII,
)
_INJURY = re.compile(
    r"(?<![a-z0-9_-])(?:broke|hurt|injured|sprained|twisted|fractured|dislocated)"
    r"[ \t]+(?:my|your|our|his|her|their|the|a)[ \t]+(?:left[ \t]+|right[ \t]+)?"
    r"(?:arm|leg|wrist|shoulder|ankle|foot|hand|back|neck|hip|knee|finger|toe|elbow|rib)(?![a-z0-9_-])",
    re.IGNORECASE | re.ASCII,
)
_DEBT = re.compile(
    r"(?<![a-z0-9_-])owe[sd]?(?:[ \t]+[a-z]{1,24}){0,3}(?=[ \t]+[$£€¥0-9])"
    r"|(?<![a-z0-9_-])(?:earned|won|received|saved|made)[ \t]+(?:(?:some|a lot of|so much|the|prize)[ \t]+)?money(?![a-z0-9_-])",
    re.IGNORECASE | re.ASCII,
)
_PAY = re.compile(
    r"(?<![a-z0-9_-])pay(?:s|ing)?[ \t]+[a-z]{1,30}[ \t]+(?:[$£€¥]?[0-9]{1,7}[kK]?|[a-z]{3,12}[ \t]+(?:bucks|dollars))"
    r"[ \t]+(?:a|an|per)[ \t]+(?:hour|day|week|month|year)(?![a-z0-9_-])",
    re.IGNORECASE | re.ASCII,
)
_EARNER = re.compile(
    r"(?<![A-Za-z0-9_'-])(?:(?:[Mm]y|[Hh]is|[Hh]er|[Tt]heir) )?"
    r"([A-Z][a-z]{1,29}|[Ii]|he|she|they|you|we|boss|partner|wife|husband|brother|sister|mom|dad|manager|friend|colleague|coworker)"
    r"(?:[ \t]{1,8}(?:now|still|only|currently|probably|reportedly|usually|just|is|was|are|am))?[ \t]{1,8}\Z"
)
_INCOME = re.compile(
    r"(?<![a-z0-9_-])(?:earn(?:s|ed|ing)?|mak(?:e|es|ing)|made"
    r"|tak(?:es?|ing)[ \t]+home|took[ \t]+home|bring(?:s|ing)?[ \t]+(?:home|in)"
    r"|brought[ \t]+(?:in|home)|pulls[ \t]+in|draws|(?:get|gets|getting|got|is|are|was|were)[ \t]+paid"
    r"|gross(?:es|ed|ing)?|net(?:s|ted|ting)?)(?=([ \t]{1,8}"
    r"(?:(?:roughly|about|around|almost|over|under|nearly|approximately|just|more than|less than)[ \t]{1,8}){0,2}"
    r"(?:(?:[$£€¥]|(?:usd|eur|gbp|cad|aud|rmb|cny)[ \t]{1,3})[ \t]?[0-9]"
    r"|(?:[0-9]{1,9}(?:[.,][0-9]{1,3}){0,3}|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|"
    r"twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|"
    r"sixty|seventy|eighty|ninety|a)(?:[ -](?:one|two|three|four|five|six|seven|eight|nine|hundred)){0,2})"
    r"[ \t]{0,4}(?:k|grand|thousand|million|dollars?|bucks|pounds?|euros?|usd|gbp|eur|"
    r"(?:a|an|per|each|every)[ \t]{1,4}(?:year|month|week|hour|day)|annually|monthly|yearly)(?![a-z0-9_-]))))",
    re.IGNORECASE | re.ASCII,
)
_CJK_INCOME = re.compile(
    r"(?:月入|年入|日入|(?:(?:每|一)(?:年|个?月|個月|周|週|天|小时|小時)|税后|稅後|税前|稅前)"
    r"(?:(?:税后|稅後|税前|稅前)(?:能?[拿挣掙赚賺]|到手)?"
    r"|能?(?:挣到?|掙到?|赚到?|賺到?|拿到?|领到?|領到?|到手|实发|實發|入账|入帳)))"
    r"(?=((?:大概|差不多|大约|大約|约|約|有|是)?[ \t]{0,4}[¥￥$]?"
    r"[0-9零〇一二两兩三四五六七八九十百千万萬亿億.,]{1,16}"
    r"(?:[kKwW元块塊万萬千百亿億]|美元|人民币|人民幣)))"
)
_JOIN = re.compile(
    r"(?<![a-z0-9_-])(?:and|but|because|while|although|so|since|before|after)(?![a-z0-9_-])"
    r"|所以|因为|因為|但是|不过|不過|虽然|雖然|同时|同時",
    re.IGNORECASE | re.ASCII,
)
_PRODUCT_MODIFIERS = re.compile(
    r"(?:的|证|證|权|權|科|医生|醫生|传票|申請|申请|延期|预约|預約|查询|查詢|审核|審核|"
    r"上传|上傳|扫描|掃描|識別|识别|进度|進度|预测|預測|违约|違約|文书|直播|数据|資料|"
    r"重置|报告|報告|记录|記錄|审批|管理|结果|結果|换算|计算|生成|文案|欠款|预约挂号|术后护理){1,3}"
)
_PERSONAL_EVENTS = {"health": _INJURY, "money": _DEBT, "salary": _PAY}
_EMPHASIS = frozenset("*_")

_MASK = r"[*\u2022\u25cf#xX]"
_NUMBER = (
    r"(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)"
    r"(?![0-9])"
)
_CURRENCY = (
    r"[$\u00a3\u00a5\u20a0-\u20bf\uffe5]"
    r"|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z])"
)
_CURRENCY_WORD = (
    r"(?:dollars?|bucks|euros?|pounds?|yuan|rupees?|yen)(?![A-Za-z])"
    r"|元|块|美元|欧元|英镑|日元|港币|塊|歐元|英鎊|港幣|円"
)
_SCALE = (
    r"(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])"
    r"|万|千|百万|亿|萬|百萬|億"
)
_RATE = r"(?:\/|per[ \t]+)(?:h|hr|hour|mo|month|yr|year|annum|wk|week|day)(?![A-Za-z])"
_STRONG_VALUE = re.compile(
    r"(?<![0-9A-Za-z])[0-9*\u2022\u25cf#xX._]{3}[-. ][0-9*\u2022\u25cf#xX._]{2}[-. ][0-9]{4}(?![0-9])"
    rf"|(?<![*\u2022\u25cf#xX0-9A-Za-z]){_MASK}{{4}}(?:[ -]?{_MASK}{{4}}){{0,2}}[ -]?[0-9]{{4}}(?![0-9])"
    r"|(?<![0-9])(?:[0-9]{4}[ -]?){3}[0-9]{1,7}(?![0-9])"
    r"|(?<![0-9A-Za-z_])[A-Za-z]{1,2}[0-9]{6,9}(?![0-9A-Za-z_])"
    rf"|(?:{_CURRENCY})[ \t]?{_NUMBER}"
    rf"|(?<![0-9A-Za-z_.,]){_NUMBER}[ \t]?(?:(?:{_SCALE})[ \t]?)?(?:{_CURRENCY}|{_CURRENCY_WORD})",
    re.IGNORECASE | re.ASCII,
)
_COUNTED_VALUE = re.compile(
    r"(?<![0-9A-Za-z_])[0-9]{8,}[Xx]?(?![0-9A-Za-z_])"
    r"|(?<![0-9A-Za-z_.,'])[0-9]{1,3}(?:[,'_][0-9]{3}){1,5}(?![0-9]|[.,][0-9])",
    re.ASCII,
)
# Match a rate or decimal before its year-like prefix, as in `2000/mo`.
_WEAK_VALUE = re.compile(
    rf"(?<![A-Za-z0-9_.,]){_NUMBER}[ \t]?(?:{_SCALE}|{_RATE})"
    r"|(?<![A-Za-z0-9_.,])[0-9]{3,12}[.,][0-9]{2}(?![0-9]|[.,][0-9])"
    r"|(?<![A-Za-z0-9_.,/#-])(?:[A-Za-z]{1,3}-?)?[0-9](?:[ -]?[0-9]){3,11}(?![0-9])"
    r"|(?<![A-Za-z0-9_.,])[0-9]{1,3}(?:[. \u00a0][0-9]{3}){1,5}(?![0-9]|[.,][0-9])",
    re.IGNORECASE | re.ASCII,
)
_IDENTIFIER = re.compile(
    r"(?<![A-Za-z0-9_])(?=[A-Z0-9]{6,20}(?![A-Za-z0-9_]))(?=[A-Z]{0,5}[0-9])(?=(?:[A-Z]*[0-9]){2})"
    r"(?![A-Z]+[0-9]{1,4}(?![A-Za-z0-9_]))(?![0-9]+(?![A-Za-z0-9_]))[A-Z0-9]{6,20}",
    re.ASCII,
)
_NOT_DIGITS = re.compile(r"[^0-9]+")
_NUMBER_AFTER_HASH = re.compile(r"[ \t]{0,2}[0-9]{4,19}(?![0-9])", re.ASCII)
_MASKED_CARD = re.compile(
    rf"(?<![*\u2022\u25cf#xX0-9A-Za-z]){_MASK}{{4}}(?:[ -]?{_MASK}{{4}}){{0,2}}[ -]?[0-9]{{4}}(?![0-9])"
)
_SHORT_MASK = re.compile(
    r"(?<![A-Za-z0-9*\u2022\u25cf#])[*\u2022\u25cfxX]{1,4}[ -]?[0-9]{4}(?![0-9])"
)
_PAYMENT_HANDLE = re.compile(
    r"(?:支付宝|支付寶|微信(?:支付)?)(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)[ \t]*(?::[ \t]*)?"
    r"(?:[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}|wxid_[A-Za-z0-9_-]{3,40})"
)
_TABLE_LINE = re.compile(r"(?<![^\n\r])[^\n\r]*(?:\|[^\n\r]*\||\t|,)[^\n\r]*")
_AMOUNT = re.compile(
    rf"(?:{_CURRENCY})[ \t]?{_NUMBER}"
    rf"|(?<![0-9A-Za-z_.,]){_NUMBER}[ \t]?(?:(?:{_SCALE})[ \t]?)?(?:{_CURRENCY}|{_CURRENCY_WORD})"
    rf"|(?<![A-Za-z0-9_.,]){_NUMBER}[ \t]?(?:{_SCALE}|{_RATE})",
    re.IGNORECASE | re.ASCII,
)
# The fourth letter of an Indian PAN identifies the type of holder.
_PAN = re.compile(
    r"(?<![A-Za-z0-9])[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z](?![A-Za-z0-9])", re.ASCII
)
_MY_NUMBER = re.compile(r"(?<![0-9])[0-9]{4}[ -]?[0-9]{4}[ -]?[0-9]{4}(?![0-9])", re.ASCII)
_SORT_CODE_ACCOUNT = re.compile(
    r"(?<![0-9])[0-9]{2}-[0-9]{2}-[0-9]{2}[ ,]{1,2}[0-9]{8}(?![0-9])", re.ASCII
)
_UPI_ID = re.compile(
    r"(?<![A-Za-z0-9])upi(?:[ \t_-]?(?:id|handle|vpa|address))?[ \t]*(?:[:=][ \t]*)?"
    r"[A-Za-z0-9._-]{2,64}@[A-Za-z]{2,32}(?![A-Za-z0-9.@])",
    re.IGNORECASE | re.ASCII,
)
_LAST_DIGITS_VALUE = re.compile(r"(?:尾号|尾號|尾数|尾數|下4桁|下四桁)[ \t]*[0-9]{4}(?![0-9])")
_CARD_MENTION = re.compile(
    r"卡|カード|(?<![A-Za-z0-9])cards?(?![A-Za-z0-9])", re.IGNORECASE | re.ASCII
)
_ACCOUNT_WORD = re.compile(
    r"(?<![A-Za-z0-9])(?:routing|aba|rtn|accounts?|acct|checking|savings|ach|wire|bank(?:ing)?"
    r"|deposit)(?![A-Za-z0-9])|账户|账号|帐户|帐号|帳戶|帳號|賬戶|賬號|银行|銀行|汇款|匯款|电汇|電匯",
    re.IGNORECASE | re.ASCII,
)
_LINE = re.compile(r"[^\n\r\u2028\u2029]+")
# A comma before a digit can be part of a number.
_CELL_COMMA = re.compile(
    r",(?=[^0-9\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])"
)
_PLAIN_YEAR = re.compile(r"(?:19|20)[0-9]{2}|(?:19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2}", re.ASCII)
_LAST_DIGITS = re.compile(
    r"(?<![A-Za-z0-9])(?:last|final|ending|ends)(?![A-Za-z0-9])|尾号|尾数|尾號|尾數|[后後末][四4]位|下[四4]桁",
    re.IGNORECASE | re.ASCII,
)
_UNIT_AFTER = re.compile(r"[ \t]{0,2}(%|[A-Za-z]{1,12})(?![A-Za-z])", re.ASCII)
_WORD_BEFORE = re.compile(r"(?<![A-Za-z])([A-Za-z]{1,12})[ \t]{0,2}[:#]?[ \t]{0,2}\Z", re.ASCII)
_PORT_AFTER_HOST = re.compile(
    rf"[^{SPACE_CHARS}]*(?:\.[^{SPACE_CHARS}]*|localhost|:\/\/[^{SPACE_CHARS}/:@]+):\Z",
    re.IGNORECASE,
)
_UNITS = frozenset(
    "% percent ms msec s sec secs second seconds min mins minute minutes h hr hrs hour hours d day"
    " days wk week weeks mo month months yr year years rows row records record items item"
    " requests request req reqs rps qps tps users user files file lines line loc bytes byte b kb"
    " mb gb tb kib mib gib px pt em times retries tries attempts calls tokens token chars"
    " characters entries entry events event messages msgs docs pages results ops iterations"
    " steps threads workers connections conns nodes pods cores errors tests cases commits words"
    " columns cols fields keys ids accounts customers orders transactions invoices jobs tasks"
    " queries rules points".split()
)
_REFERENCES = frozenset(
    "port ports pr prs mr issue issues ticket tickets bug bugs version ver build builds line"
    " lines http https error errors err status step release sprint rfc iso commit pid row"
    " page item node attempt run job task story epic cve ref chapter section figure table"
    " option rule column phase round batch region zone room ext vlan timeout timeouts".split()
)
_DIGIT = re.compile(r"[0-9\uff10-\uff19]")
_LETTERS = re.compile(r"[A-Za-z]+")
_TIMES = re.compile(
    r"(?<![A-Za-z0-9])[0-9]{1,2}(?::[0-9]{2})?[ \t]?(?:am|pm)(?![A-Za-z0-9])"
    r"|(?<![A-Za-z0-9:])[0-9]{1,2}:[0-9]{2}(?![0-9:])(?![ \t]?(?:utc|gmt|z)(?![A-Za-z0-9]))"
    r"|(?<![A-Za-z0-9])[0-9]{1,2}(?:st|nd|rd|th)(?![A-Za-z0-9])(?![ \t]*-[ \t]*party)"
    r"(?![ \t]+(?:attempts?|tries|try|retry|retries|pass|passes|runs?|calls?|requests?"
    r"|times?|iterations?|pages?|rows?|columns?|items?|steps?|lines?|fields?|bytes?"
    r"|characters?|digits?|batch|batches|levels?|layers?|nodes?|shards?|replicas?"
    r"|workers?|versions?|releases?|builds?|tests?|cases?|records?|entry|entries"
    r"|tokens?|rounds?|chunks?|frames?|slots?|tiers?|tabs?|queries|query|percentiles?"
    r"|party|parties)(?![A-Za-z0-9]))"
    r"|(?<![0-9])[0-9]{1,2}[号日](?!志|集群|节点|机|服务器|库|表|实例|分片|环境|版|端口|字段|进程|线程|队列)",
    re.IGNORECASE | re.ASCII,
)

Span = tuple[int, int]


@dataclass(frozen=True)
class Recognition:
    """Classes found in the text and the matching terms. Secret values are never included."""

    classes: frozenset[str]
    matched: dict[str, tuple[str, ...]]
    signals: dict[str, tuple[str, ...]] = field(default_factory=dict, compare=False)
    semantic: local_semantic.SemanticResult = local_semantic.SemanticResult()

    @property
    def rule_classes(self) -> frozenset[str]:
        return self.classes - self.semantic.labels


@dataclass(frozen=True)
class _Matcher:
    """One class list compiled: its ASCII terms as one regex, the others as substrings.

    `anchors` holds the first word of every ASCII term. A term can match only where its
    first word stands as a whole word, so a text without any of them skips the regex.
    None means some term starts with punctuation and the regex always runs.
    """

    ascii: re.Pattern[str] | None
    others: tuple[str, ...]
    anchors: frozenset[str] | None = None

    def ascii_for(self, words: frozenset[str]) -> re.Pattern[str] | None:
        if self.anchors is not None and self.anchors.isdisjoint(words):
            return None
        return self.ascii


@functools.lru_cache(maxsize=256)
def _matcher(terms: tuple[str, ...], label: bool) -> _Matcher:
    """Compile a word list. List order decides between overlapping ASCII words."""
    edge = "a-z0-9" if label else "a-z0-9_-"
    space = f"[{SPACE_CHARS}-]" if label else SPACE

    spaces = _LABEL_TERM_SPACES if label else _TERM_SPACES

    def body_of(term: str) -> str:
        """Combine repeated separators to avoid backtracking over adjacent runs."""
        parts, at = [], 0
        for run in spaces.finditer(term):
            size = run.end() - run.start()
            parts += [
                re.escape(term[at : run.start()]),
                space + ("+" if size == 1 else f"{{{size},}}"),
            ]
            at = run.end()
        return "".join(parts) + re.escape(term[at:])

    head = f"(?<![{edge}])"
    alternatives: list[tuple[bool, str]] = []
    others: list[str] = []
    anchors: set[str] | None = set()
    for raw in terms:
        term = _term_key(raw)
        if not term:
            continue
        if not _PRINTABLE_ASCII.fullmatch(term):
            others.append(utf16_view(term))
            continue
        needs_edge = term[0] in _LETTERS_AND_DIGITS
        if anchors is not None and needs_edge:
            anchors.add(_TOKEN.match(term).group())
        else:
            anchors = None
        tail = f"(?![{edge}])" if term[-1] in _LETTERS_AND_DIGITS else ""
        alternatives.append((needs_edge, body_of(term) + tail))
    # Check a shared word boundary once per position, even for long software word lists.
    if anchors is not None and alternatives:
        source = head + "(?:" + "|".join(body for _, body in alternatives) + ")"
    else:
        source = "|".join(head + body if needs_edge else body for needs_edge, body in alternatives)
    pattern = re.compile(source, re.IGNORECASE | re.ASCII) if source else None
    return _Matcher(pattern, tuple(others), None if anchors is None else frozenset(anchors))


def _without_exceptions(text: str, exceptions: tuple[str, ...], label: bool) -> str:
    """Blank each exception with equal-length spaces to preserve surrounding word edges."""
    if not exceptions or not text:
        return text
    matcher = _matcher(exceptions, label)
    if matcher.ascii is not None:
        text = matcher.ascii.sub(lambda hit: " " * len(hit.group()), text)
    for term in matcher.others:
        text = text.replace(term, " " * len(term))
    return text


def _hits(
    text: str,
    matcher: _Matcher,
    title: re.Pattern[str] | None,
    *,
    whole: bool,
    words: frozenset[str],
) -> tuple[int, list[str]]:
    """How many hits a class has in `text`, and its distinct strings in the order found.

    `words` are the lowercased ASCII words of `text`, which let a class skip its regex.
    """
    count = 0
    keys: dict[str, None] = {}
    for pattern in (title, matcher.ascii_for(words)):
        if pattern is None:
            continue
        for hit in pattern.finditer(text):
            keys[_SPACE_RUN.sub(" ", hit.group().lower())] = None
            count += 1
            if not whole and count > _HIT_CAP:
                break
    for term in matcher.others:
        hits = text.count(term)
        if hits:
            keys[term] = None
            count += hits
    return count, list(keys)


def _term_key(raw: str) -> str:
    """Normalize terms for both matching and context lookup."""
    return js_trim(raw).translate(_TERM_FOLD).translate(_CURLY_APOSTROPHES)


@functools.lru_cache(maxsize=256)
def _split(words: tuple[str, ...], context: tuple[str, ...]) -> tuple[_Matcher, _Matcher]:
    """Compile separate matchers for standalone and context-dependent terms."""
    marked = frozenset(_term_key(term) for term in context)
    alone, cued = [], []
    for term in words:
        target = cued if _term_key(term) in marked else alone
        target.append(term)
    return _matcher(tuple(alone), False), _matcher(tuple(cued), False)


def _occurrences(text: str, term: str) -> Iterator[Span]:
    at = text.find(term)
    while at >= 0:
        yield at, at + len(term)
        at = text.find(term, at + len(term))


def _spans(text: str, matcher: _Matcher, words: frozenset[str]) -> list[Span]:
    ascii = matcher.ascii_for(words)
    found = [hit.span() for hit in ascii.finditer(text)] if ascii else []
    for term in matcher.others:
        found.extend(_occurrences(text, term))
    return found


def _document(run: str, call: bool) -> tuple[Span, bool] | None:
    """Return the extension span and personal cue flag, or None for code."""
    lead = len(run) - len(run.lstrip(_RUN_START))
    core = run[lead:].rstrip(_RUN_END)
    path = core.split("#", 1)[0].split("?", 1)[0]
    end = lead + len(core)
    if _SOURCE_FILE.search(path):
        return None
    found = _DOCUMENT_FILE.search(path)
    if found and "://" in core and not _CODE_HOST.search(core):
        return (lead + found.start(), lead + found.end()), True
    personal = _PERSONAL_FOLDER.search(core) is not None
    home = _HOME_FOLDER.match(core)
    folders = core[home.end() :] if home else core
    if not personal and (call or _CODE_FOLDER.search(folders) or _DATA_FILE.search(path)):
        return None
    if found:
        own = personal or _PATH.search(path) or not _PROJECT_FILE.fullmatch(path)
        return (lead + found.start(), lead + found.end()), bool(own)
    if personal or home or "://" in core or (_WEB_HOST.fullmatch(core) and not _MEMBER.match(core)):
        return (end, end), personal
    return None


def _holds_call(view: str, start: int, text: str) -> bool:
    """Distinguish calls from parenthetical descriptions."""
    for hit in _CALL.finditer(text):
        if _DESCRIPTION.match(view, start + hit.end() - 1) is None:
            return True
    return False


def _shows_code(text: str, call: bool) -> bool:
    """Check for a call, a path or a file extension."""
    if call or _CODE_SHAPE.search(text):
        return True
    path = text.rstrip(_RUN_END).split("#", 1)[0].split("?", 1)[0]
    return any(found.search(path) for found in (_DOCUMENT_FILE, _SOURCE_FILE, _DATA_FILE))


def _mask_quotes(view: str, code: list[Span]) -> str:
    def blank(hit: re.Match[str]) -> str:
        quoted = hit.group()
        inner = quoted[1:-1]
        # Backticks around a personal document should preserve the file name.
        if not quoted.startswith("``") and _ASCII_RUN.fullmatch(inner):
            found = _document(inner, _holds_call(inner, 0, inner))
            if found is not None and found[1]:
                return f" {inner} "
        code.append(hit.span())
        return " " * len(quoted)

    return _QUOTED_CODE.sub(blank, view)


def _blank_code(view: str) -> tuple[str, list[Span], list[Span], bool]:
    """Return offset-preserving masked text, code spans, document spans and a personal cue flag."""
    code: list[Span] = []
    documents: list[Span] = []
    cue = False

    view = _mask_quotes(view, code)
    if not _CODE_MARK.search(view):
        return view, code, documents, cue

    def mask_path(hit: re.Match[str]) -> str:
        if _PERSONAL_FOLDER.search(hit.group()) or _HOME_FOLDER.match(hit.group()):
            return hit.group()
        code.append(hit.span())
        return " " * len(hit.group())

    view = _CJK_PATH.sub(mask_path, view)
    blanks: list[Span] = []

    def classify(text: str, begin: int) -> None:
        nonlocal cue
        if "@" in text and _MAILBOX.fullmatch(text.lstrip(_RUN_START).rstrip(_RUN_END)):
            documents.append((begin, begin + len(text)))
            return
        call = _holds_call(view, begin, text)
        if not _shows_code(text, call):
            return
        document = _document(text, call)
        if document is None:
            # Punctuation after code still ends the sentence.
            stop = begin + len(text.rstrip(_CODE_TAIL))
            blanks.append((begin, stop))
            code.append((begin, stop))
            return
        (low, high), personal = document
        documents.append((begin, begin + len(text)))
        cue = cue or personal
        if low < high:
            blanks.append((begin + low, begin + high))

    for run in _ASCII_RUN.finditer(view):
        text = run.group()
        if not _CODE_MARK.search(text):
            continue
        # A Markdown link target can be code even when its label is prose.
        link = text.find("](")
        if link >= 0:
            classify(text[: link + 1], run.start())
            classify(text[link + 2 :], run.start() + link + 2)
        else:
            classify(text, run.start())
    if blanks:
        parts, at = [], 0
        for begin, stop in blanks:
            parts += [view[at:begin], " " * (stop - begin)]
            at = stop
        view = "".join(parts) + view[at:]
    return view, code, documents, cue


def _ends(view: str, pattern: re.Pattern[str]) -> list[int]:
    return [hit.start() for hit in pattern.finditer(view)]


def _around(ends: list[int], start: int, end: int, size: int) -> Span:
    """Return the enclosing clause or sentence as a half-open interval."""
    at = bisect_left(ends, start)
    low = ends[at - 1] + 1 if at else 0
    after = bisect_left(ends, end)
    return low, ends[after] if after < len(ends) else size


class _Surroundings:
    """Cache personal and software cues for one note field."""

    def __init__(
        self, view: str, code: list[Span], documents: list[Span], cue: bool, cues: NoteCues
    ) -> None:
        self._view = view
        self._code = code
        self._documents = documents
        self._document_cue = cue
        self._cues = cues
        self._signals: dict[str, list[int]] = {}

    @functools.cached_property
    def _named(self) -> str:
        return _without_exceptions(self._view, self._cues.exceptions, False)

    @functools.cached_property
    def _named_words(self) -> frozenset[str]:
        return _words_of(self._named)

    @functools.cached_property
    def _personal(self) -> tuple[list[int], list[int]]:
        found = _spans(self._named, _matcher(self._cues.personal, False), self._named_words)
        found += [hit.span() for hit in _TIMES.finditer(self._view)]
        found += [hit.span() for hit in _NAME_POSSESSIVE.finditer(self._named)]
        return sorted(start for start, _ in found), sorted(end for _, end in found)

    @functools.cached_property
    def _purchase_cues(self) -> list[int]:
        terms = _matcher(purchase_cues(), False)
        return sorted(start for start, _ in _spans(self._view, terms, _words_of(self._view)))

    @functools.cached_property
    def _possessive_ends(self) -> list[int]:
        possessive = _matcher(self._cues.possessive, False)
        found = [stop for _, stop in _spans(self._named, possessive, self._named_words)]
        found += [hit.end() for hit in _NAME_POSSESSIVE.finditer(self._named)]
        found += [hit.end() for hit in _CJK_NAME_POSSESSIVE.finditer(self._named)]
        return sorted(found)

    @functools.cached_property
    def _owned_words(self) -> set[str]:
        return {
            hit[1].lower()
            for end in self._possessive_ends
            if (hit := _OWNED_WORD.match(self._named, end))
        }

    @functools.cached_property
    def _clause_ends(self) -> list[int]:
        return _ends(self._view, _CLAUSE_END)

    @functools.cached_property
    def _sentence_ends(self) -> list[int]:
        return _ends(self._view, _SENTENCE_END)

    @functools.cached_property
    def _people(self) -> list[int]:
        """Return the sorted offsets of names, roles and titles."""
        named = self._named
        names = given_names()
        found = [hit.start() for hit in _CAPITALIZED_WORD.finditer(named) if hit.group() in names]
        found += [hit.start() for hit in _PERSON_TITLE.finditer(named)]
        found += [hit.start() for hit in _CJK_PERSON.finditer(named)]
        return sorted(found)

    @functools.cached_property
    def _view_words(self) -> frozenset[str]:
        return _words_of(self._view)

    @functools.cached_property
    def _document_starts(self) -> list[int]:
        return [begin for begin, _ in self._documents]

    def _in_document(self, start: int, end: int) -> bool:
        at = bisect_right(self._document_starts, start) - 1
        return at >= 0 and self._documents[at][1] >= end

    @functools.cached_property
    def _software(self) -> tuple[list[int], list[int]]:
        """Return parallel lists of start and end offsets for software terms and code."""
        software = _matcher(self._cues.software, False)
        found = _spans(self._view, software, self._view_words)
        # Software terms in personal paths can be ordinary folder names.
        if self._documents:
            found = [span for span in found if not self._in_document(*span)]
        found = sorted(found + self._code)
        return [begin for begin, _ in found], [stop for _, stop in found]

    def _software_before(self, start: int) -> bool:
        """Check whether the term belongs to a software phrase."""
        begins, stops = self._software
        view = self._view
        before = bisect_left(begins, start)
        for at in range(before - 1, max(-1, before - 4), -1):
            if 0 <= start - stops[at] <= 32 and _compound_gap(view[stops[at] : start], 1):
                return True
        return False

    @functools.cached_property
    def _joins(self) -> list[int]:
        return _ends(self._view, _JOIN)

    def interface(self, start: int, end: int) -> bool:
        low, high = _around(self._clause_ends, start, end, len(self._view))
        return self.product(end, "interfaces") or (
            self.product(end, "form") and _any_between(self._points("work"), low, high - 1)
        )

    def income(self, start: int, end: int, amount_end: int) -> Span | None:
        low, high = _around(self._clause_ends, start, end, len(self._view))
        left, right = _around(self._joins, start, end, len(self._view))
        if _any_between(self._points("business"), max(low, left), min(high, right) - 1):
            return None
        unit = _UNIT_AFTER.match(self._view, amount_end)
        if unit and unit[1].lower() in _UNITS:
            return None
        if self._view[start].isascii():
            prefix = self._named[max(low, start - 64) : start]
            if earner := _EARNER.search(prefix):
                if earner[1].lower() in person_rules()["organizations"]:
                    return None
                start -= len(prefix) - earner.start()
            elif start - low > 8 or js_trim(prefix):
                return None
        return start, end

    def _points(self, key: str) -> list[int]:
        if key not in self._signals:
            terms = person_rules()[key]
            if key == "relation":
                terms += kinship()
            match = _matcher(terms, False)
            if key == "pronoun":
                spans = _spans(self._named, match, self._named_words)
            else:
                spans = _spans(self._view, match, self._view_words)
            self._signals[key] = sorted(a for a, b in spans if not self._in_document(a, b))
        return self._signals[key]

    def _compound(self, starts: list[int], end: int, high: int) -> bool:
        at = bisect_left(starts, end)
        if at == len(starts) or starts[at] >= high or starts[at] - end > 64:
            return False
        return _compound_gap(self._view[end : starts[at]], 2)

    def product(self, end: int, key: str = "objects") -> bool:
        after = bisect_left(self._clause_ends, end)
        high = self._clause_ends[after] if after < len(self._clause_ends) else len(self._view)
        return self._compound(self._points(key), end, high)

    def person(self, name: str, start: int, end: int, *, strong: bool = False) -> str | None:
        text = self._view
        low, high = _around(self._clause_ends, start, end, len(text))

        def has(key: str) -> bool:
            return _any_between(self._points(key), low, high - 1)

        if self._compound(self._points("objects"), end, high):
            return None
        if self._document_cue and self._in_document(start, end):
            return "personal document"
        if (has("generic") or has("work")) and (
            has("experience")
            or has("pronoun")
            or has("first")
            or _any_between(self._people, low, high - 1)
        ):
            left, right = _around(self._joins, start, end, len(text))
            low, high = max(low, left), min(high, right)
        if has("generic"):
            return None

        before = start
        while before and (text[before - 1] in SPACE_SET or text[before - 1] in _EMPHASIS):
            before -= 1
        prefix = self._named[max(0, before - 31) : before]
        owner = _any_between(self._possessive_ends, before, start) or _CJK_NICKNAME.search(prefix)
        if self._compound(self._software[0], end, high) and not (owner and name == "family"):
            return None
        if owner:
            return "first person" if has("first") else "possessive"
        if has("work") and (
            name != "immigration"
            or _any_between(self._points("work"), low, start - 1)
            or _any_between(self._points("work"), end, high - 1)
        ):
            return None
        if _any_between(self._people, low, high - 1) or _CJK_NAME_BEFORE.search(prefix):
            return "named person"
        if has("relation"):
            return "relation"
        if has("first"):
            return "first person"
        if has("pronoun"):
            return "personal pronoun"
        if strong or has(name):
            return "personal event"
        if before <= low or text[before - 1] == ",":
            while end < high and text[end] in SPACE_SET:
                end += 1
            if end == high:
                return "personal heading"
        return None

    def admits(self, text: str, start: int, end: int, event: bool = False) -> bool:
        """Separate ownership and nearby software compounds from incidental pronouns."""
        before = start
        while before and (text[before - 1] in SPACE_SET or text[before - 1] in _EMPHASIS):
            before -= 1
        if _any_between(self._possessive_ends, before, start) or _CJK_NICKNAME.search(
            text[max(0, before - 31) : before]
        ):
            return True
        low, high = _around(self._clause_ends, start, end, len(text))
        if text[start:end].lower() in ("receipt", "receipts"):
            if not _any_between(self._purchase_cues, low, high - 1):
                return False
        if self._document_cue:
            return True
        begins, stops = self._software
        first, last = bisect_left(begins, low), bisect_left(begins, high)
        if first == last or all(
            start <= begins[at] < end and stops[at] <= end for at in range(first, last)
        ):
            return True
        after = bisect_left(begins, end)
        if (
            after < last
            and begins[after] - end <= 64
            and _compound_gap(text[end : begins[after]], 2)
        ):
            return not self._owned_words.isdisjoint(_words_of(text[start : begins[after]]))
        starts, ends = self._personal
        if _any_between(ends, low + 1, start) or _any_between(starts, end, high - 1):
            return True
        left, right = _around(self._sentence_ends, start, end, len(text))
        named = _any_between(self._people, left, right - 1)
        named = named or _CJK_NAME_BEFORE.search(self._named[max(0, start - 3) : start]) is not None
        experienced = event and _any_between(self._points("experience"), low, high - 1)
        return (named or experienced) and not self._software_before(start)


def _compound_gap(gap: str, most: int) -> bool:
    """Check for separators and up to `most` intervening words without function words."""
    if _PRODUCT_MODIFIERS.fullmatch(gap):
        return True
    found = _COMPOUND_GAP.fullmatch(gap)
    if found is None:
        return False
    words = _TOKEN.findall(gap)
    return len(words) <= most and not any(word.lower() in _FUNCTION_WORDS for word in words)


def _any_between(points: list[int], low: int, high: int) -> bool:
    """Check for a sorted point in the inclusive range from `low` to `high`."""
    at = bisect_left(points, low)
    return at < len(points) and points[at] <= high


@functools.cache
def _standalone(name: str) -> frozenset[str]:
    cls = default_policy().classes[name]
    return frozenset(cls.words).difference(cls.context)


def _note_hits(
    name: str,
    signals: dict[str, None],
    raw: tuple[str, frozenset[str]],
    own: tuple[str, frozenset[str]],
    policy_class: PolicyClass,
    title: re.Pattern[str] | None,
    around: _Surroundings,
    values: _Values | None,
    builtin: tuple[tuple[re.Pattern[str], str], ...] = (),
    spans: list[Span] | None = None,
) -> list[str]:
    """Return distinct class matches. Mask code for context words unless they label a value."""
    context = () if policy_class.tier == "never" else policy_class.context
    alone, cued = _split(policy_class.words, context)
    personal = (
        name in default_policy().classes and name in person_rules() and policy_class.tier != "never"
    )

    def label(start: int, end: int) -> bool:
        return (
            values is not None
            and values.labels(start, end)
            and not (personal and around.product(end))
        )

    labels = label if values and (not personal or name in ("money", "salary")) else None

    def admits(start: int, end: int) -> bool:
        if name == "identity" and around.interface(start, end):
            return False
        if not around.admits(own[0], start, end, personal):
            return False
        if not personal:
            return True
        return person_signal(start, end)

    def person_signal(start: int, end: int, *, strong: bool = False) -> bool:
        signal = around.person(name, start, end, strong=strong)
        if signal:
            signals[signal] = None
        return bool(signal)

    def standalone(start: int, end: int) -> bool:
        if raw[0][start:end] != own[0][start:end]:
            signals["protected term"] = None
            return True
        term = _SPACE_RUN.sub(" ", raw[0][start:end].lower())
        if name == "identity" and policy_class.tier != "never" and term in _standalone(name):
            if around.interface(start, end):
                return False
        if not personal or term not in _standalone(name):
            return True
        return person_signal(start, end, strong=True)

    builtins = ()
    if values is not None and builtin:
        wide = raw[0].translate(_VALUE_CHARS)
        builtins = tuple((pattern, wide, values.follows(kind)) for pattern, kind in builtin)
    scans = (
        (title, raw[0] if policy_class.tier == "never" else own[0], None),
        (alone.ascii_for(raw[1]), raw[0], standalone),
        (cued.ascii_for(raw[1]) if labels else None, raw[0], labels),
        *builtins,
        (cued.ascii_for(own[1]), own[0], admits),
    )
    keys: dict[str, None] = {}
    count = 0
    labeling: set[int] = set()
    for pattern, text, counts in scans:
        if pattern is None:
            continue
        for hit in pattern.finditer(text):
            start = hit.start()
            if counts is admits and start in labeling:
                continue
            if counts is not None and not counts(start, hit.end()):
                continue
            if counts is None:
                signals["named person"] = None
            elif counts is not admits and counts is not standalone:
                signals["value"] = None
                labeling.add(start)
            keys[_SPACE_RUN.sub(" ", hit.group().lower())] = None
            count += 1
            if spans is not None:
                spans.append(hit.span())
            elif count > _HIT_CAP:
                break
    for terms, source, accepts in (
        (alone.others, raw[0], standalone),
        (cued.others if labels else (), raw[0], labels),
        (cued.others, own[0], admits),
    ):
        for term in terms:
            for span in _occurrences(source, term):
                if accepts(*span):
                    if accepts is labels:
                        signals["value"] = None
                    keys[term] = None
                    if spans is None:
                        break
                    spans.append(span)
    if note_terms(name) and (not keys or spans is not None):
        rule = "immigration" if name == "identity" else name
        direct = policy_class.tier == "never"
        source, words = raw if direct else own
        for start, end in _spans(source, _matcher(note_terms(name), False), words):
            if not direct:
                if around.interface(start, end):
                    continue
                if not around.admits(source, start, end, True):
                    continue
                signal = around.person(rule, start, end)
                if not signal:
                    continue
                signals[signal] = None
            keys[_SPACE_RUN.sub(" ", source[start:end].lower())] = None
            if spans is not None:
                spans.append((start, end))
            elif len(keys) > _HIT_CAP:
                break
    return list(keys)


def _is_reference(view: str, start: int, end: int) -> bool:
    """Check whether a number is a count, reference or network port."""
    after = _UNIT_AFTER.match(view, end)
    if after and after.group(1).lower() in _UNITS:
        return True
    head = view[max(0, start - 30) : start]
    if head.endswith("#") or _named_reference(view, start, end):
        return True
    word = _WORD_BEFORE.search(head)
    if word and word.group(1).lower() in _REFERENCES:
        return True
    return _PORT_AFTER_HOST.search(head) is not None


def _is_row(line: str) -> bool:
    return line.count("|") >= 2 or "\t" in line or len(_CELL_COMMA.findall(line)) >= 2


def _named_reference(view: str, start: int, end: int) -> bool:
    """Check for a prefix such as `PR` or `v` directly on a number."""
    prefix = _LETTERS.match(view, start, end)
    if prefix is None:
        return False
    name = prefix.group().lower()
    return name == "v" or name in _REFERENCES


def _my_number(digits: str) -> bool:
    """Validate the check digit of a Japanese My Number."""
    total = sum(int(digits[10 - at]) * (at + 2 if at < 6 else at - 4) for at in range(11))
    rest = total % 11
    return int(digits[11]) == (0 if rest <= 1 else 11 - rest)


class _Values:
    """Match normalized values using the original punctuation for boundaries."""

    def __init__(self, view: str) -> None:
        self._marks = view
        self._view = view.translate(_VALUE_CHARS)

    @functools.cached_property
    def _last_digits(self) -> bool:
        return _LAST_DIGITS.search(self._view) is not None

    @functools.cached_property
    def _example_spans(self) -> list[Span]:
        """Find published card and IBAN examples in test contexts."""
        if _TEST_CONTEXT.search(self._view) is None:
            return []
        return sorted(published_card_spans(self._view) + example_iban_spans(self._view))

    def _in_example(self, at: int) -> bool:
        spans = self._example_spans
        index = bisect_right(spans, (at, len(self._view) + 1)) - 1
        return index >= 0 and at < spans[index][1]

    def _candidates(self, *patterns: re.Pattern[str]) -> Iterator[re.Match[str]]:
        for pattern in patterns:
            reference = _named_reference if pattern is _STRONG_VALUE else _is_reference
            weak = pattern in (_WEAK_VALUE, _IDENTIFIER)
            for hit in pattern.finditer(self._view):
                if weak and not self._last_digits and _PLAIN_YEAR.fullmatch(hit.group()):
                    continue
                if not self._in_example(hit.start()) and not reference(self._view, *hit.span()):
                    yield hit

    @functools.cached_property
    def _strong(self) -> bool:
        """Check for values that qualify context words anywhere in the field."""
        view = self._view
        if any(self._candidates(_STRONG_VALUE, _COUNTED_VALUE)):
            return True
        rows = [line.span() for line in _LINE.finditer(view) if _is_row(line.group())]
        if not rows:
            return False
        starts = [begin for begin, _ in rows]
        for at in self._weak:
            row = bisect_right(starts, at) - 1
            if row >= 0 and at < rows[row][1]:
                return True
        return False

    @functools.cached_property
    def _weak(self) -> list[int]:
        """Find values that need a label in the same sentence or a table header."""
        return sorted(hit.start() for hit in self._candidates(_WEAK_VALUE, _IDENTIFIER))

    @functools.cached_property
    def _sentence_ends(self) -> list[int]:
        return _ends(self._marks, _SENTENCE_END)

    @functools.cached_property
    def families(self) -> dict[str, tuple[str, ...]]:
        """Return classes and display terms for values recognized independently of labels."""
        view = self._view
        found: dict[str, tuple[str, ...]] = {}
        money = ("iban",) if ibans(view, _TEST_CONTEXT.search(view) is None) else ()
        accounts: list[int] | None = None

        def named_account(start: int, end: int) -> bool:
            nonlocal accounts
            if accounts is None:
                accounts = [hit.start() for hit in _ACCOUNT_WORD.finditer(view)]
            low, high = _around(self._sentence_ends, start, end, len(view))
            return _any_between(accounts, low, high - 1)

        if any(named_account(start, start + 9) for start in routing_numbers(view)):
            money += ("routing number",)
        if any(named_account(*hit.span()) for hit in _SORT_CODE_ACCOUNT.finditer(view)):
            money += ("sort code",)
        if _UPI_ID.search(view):
            money += ("upi id",)
        handle = _PAYMENT_HANDLE.search(view)
        if handle:
            money += (handle.group()[:4],)
        # Several card suffixes can share one long clause. Scan it only once.
        checked_until = 0
        for hit in _LAST_DIGITS_VALUE.finditer(view):
            if hit.start() < checked_until:
                continue
            low, high = _around(self._clause_ends, hit.start(), hit.end(), len(view))
            checked_until = high
            if _CARD_MENTION.search(view[low:high]):
                money += (hit.group()[:2],)
                break
        if money:
            found["money"] = money
        if resident_ids(view):
            found["identity"] = ("resident id",)
        return found

    @functools.cached_property
    def _spans(self) -> list[Span]:
        """Collect distinct values, excluding repeated-digit templates."""
        hits = self._candidates(_STRONG_VALUE, _COUNTED_VALUE, _WEAK_VALUE, _IDENTIFIER)
        return sorted(
            {hit.span() for hit in hits if len(set(_NOT_DIGITS.sub("", hit.group()))) > 1}
        )

    @functools.cached_property
    def _starts(self) -> list[int]:
        return sorted({start for start, _ in self._spans})

    @functools.cached_property
    def _kind_starts(self) -> dict[str, list[int]]:
        """Group candidate offsets by the kind of value a label requires."""
        view = self._view
        last = self._last_digits

        def digits(start: int, end: int) -> int:
            return len(_NOT_DIGITS.sub("", view[start:end]))

        masked = [hit.start() for hit in _MASKED_CARD.finditer(view)]
        masked += [hit.start() for hit in _SHORT_MASK.finditer(view)]
        cards = [
            hit.start() for hit in _CARD_NUMBER.finditer(view) if not self._in_example(hit.start())
        ]
        short = [start for start, end in self._spans if digits(start, end) >= 4] if last else []
        number = [start for start, end in self._spans if digits(start, end) >= 6]
        amounts = [hit.start() for hit in self._candidates(_AMOUNT)]
        pans = [hit.start() for hit in _PAN.finditer(view)]
        my_number_starts = [
            hit.start()
            for hit in _MY_NUMBER.finditer(view)
            if _my_number(_NOT_DIGITS.sub("", hit.group()))
        ]
        return {
            "card": sorted(set(cards + masked + short)),
            "number": sorted(set(number + masked + cards + short)),
            "amount": sorted(set(amounts)),
            "pan": pans,
            "mynumber": my_number_starts,
        }

    @functools.cached_property
    def _clause_ends(self) -> list[int]:
        return _ends(self._marks, _CLAUSE_END)

    @functools.cached_property
    def _columns(self) -> list[tuple[Span, Span]]:
        """Pair each table header or SQL column list with the span of its values."""
        view = self._view
        found = []
        lines = list(_TABLE_LINE.finditer(view))
        at = 0
        while at < len(lines):
            stop = at + 1
            while stop < len(lines) and lines[stop].start() <= lines[stop - 1].end() + 2:
                stop += 1
            if stop - at > 1:
                found.append(
                    (lines[at].span(), (lines[at + 1].start(), lines[min(stop, at + 21) - 1].end()))
                )
            at = stop
        found += [(hit.span(1), hit.span(2)) for hit in _SQL_INSERT.finditer(view)]
        return found

    def _heads(self, end: int, found: list[int]) -> bool:
        """Check whether the header contains a label with a corresponding value below it."""
        for (low, high), (first, last) in self._columns:
            if low < end <= high and _any_between(found, first, last - 1):
                return True
        return False

    def follows(self, kind: str) -> Callable[[int, int], bool]:
        """Match a value after a label in its clause, sentence or table."""
        view = self._view

        def judge(_start: int, end: int) -> bool:
            if view[end - 1 : end] == "#":
                number_match = _NUMBER_AFTER_HASH.match(view, end)
                if number_match and (len(number_match.group().strip()) >= 6 or self._last_digits):
                    return True
            found = self._starts if kind == "value" else self._kind_starts[kind]
            if not found:
                return False
            ends = self._sentence_ends if kind == "amount" else self._clause_ends
            boundary_index = bisect_left(ends, end)
            high = ends[boundary_index] if boundary_index < len(ends) else len(view)
            return _any_between(found, end, high - 1) or self._heads(end, found)

        return judge

    def labels(self, start: int, end: int) -> bool:
        """Check for a strong value in the field or a weaker one elsewhere in the sentence."""
        if self._strong:
            return True
        weak = self._weak
        if not weak:
            return False
        low, high = _around(self._sentence_ends, start, end, len(self._view))
        return _any_between(weak, low, start - 1) or _any_between(weak, end, high - 1)


def recognize(
    text: str,
    policy: Policy,
    mode: Mode = "content",
    talk: bool = False,
    *,
    use_semantic: bool = True,
) -> Recognition:
    """Return rule matches and, for prose in note mode, optional semantic additions."""
    found = _words(text, policy, mode, talk)
    if (holds_note_secret if mode == "note" else holds_secret)(text):
        found = replace(found, classes=found.classes | {"secret"})
    if mode == "note" and use_semantic and local_semantic.enabled():
        return _augment_note(text, policy, talk, found)
    return found


def _augment_note(text: str, policy: Policy, talk: bool, found: Recognition) -> Recognition:
    """Only ask-tier classes allowed by this recognition context can be added."""
    # No inference on a detected credential. A blank probe reports model availability.
    outcome = local_semantic.classify("" if "secret" in found.classes else text)
    if not outcome.labels:
        return replace(found, semantic=outcome)
    view = utf16_view(text).translate(_CURLY_APOSTROPHES).translate(_TEXT_FOLD)
    additions = frozenset(
        name
        for name in outcome.labels & local_semantic.CLASSES - found.classes
        if (cls := policy.classes.get(name)) is not None
        and cls.tier == "ask"
        and (talk or not cls.talk_only)
        and _without_exceptions(view, cls.exceptions, False) == view
    )
    return replace(
        found, classes=found.classes | additions, semantic=replace(outcome, labels=additions)
    )


def conversation_values(text: str) -> Iterator[str]:
    """Yield candidate identifiers and amounts in a field held by the conversation policy."""
    view = text.translate(_VALUE_CHARS)
    for pattern in (
        _STRONG_VALUE,
        _COUNTED_VALUE,
        _WEAK_VALUE,
        _IDENTIFIER,
        _AMOUNT,
        _PAN,
        _MY_NUMBER,
        _SHORT_MASK,
    ):
        for hit in pattern.finditer(view):
            yield text[hit.start() : hit.end()]


def conversation_words(
    text: str,
    policy: Policy,
    *,
    handoff: bool = False,
    spans: dict[str, list[Span]] | None = None,
) -> Recognition:
    """Check a whole message and optionally collect each matched term's UTF-16 offsets."""
    return _words(text, policy, "note", True, whole=True, handoff=handoff, spans=spans)


def _words(
    text: str,
    policy: Policy,
    mode: Mode,
    talk: bool,
    *,
    whole: bool = False,
    handoff: bool = False,
    spans: dict[str, list[Span]] | None = None,
) -> Recognition:
    """Match policy words without running secret detection."""
    caps = {"label": LABEL_CAP, "content": CONTENT_CAP, "note": NOTE_FIELD_LIMIT}
    if mode not in caps:
        raise ValueError(f"unknown recognition mode {mode!r}")
    view = utf16_view(text)
    if not whole:
        view = view[: caps[mode]]
    plain = view.translate(_CURLY_APOSTROPHES)
    view = plain.translate(_TEXT_FOLD)
    label = mode == "label"
    if label:
        view = view.replace("_", " ")
    needs_more = mode == "content" and len(view) > SHORT_CONTENT
    if mode == "note" and not handoff:
        return _note_words(view, policy, talk, plain, spans)

    matched: dict[str, tuple[str, ...]] = {}
    words = _words_of(view)
    for name, policy_class in policy.classes.items():
        if policy_class.talk_only and not talk:
            continue
        own = _without_exceptions(view, policy_class.exceptions, label)
        count, keys = _hits(
            own,
            _matcher(policy_class.words, label),
            _TITLE_PATTERNS.get(name),
            whole=whole,
            words=words if own is view else _words_of(own),
        )
        if count and (not needs_more or count >= 3 or len(keys) >= 2):
            matched[name] = tuple(from_utf16_view(key) for key in keys)
    return Recognition(frozenset(matched), matched)


def _event_spans(
    name: str, text: str, words: frozenset[str], around: _Surroundings
) -> Iterator[Span]:
    if name == "salary":
        for pattern in (_INCOME, _CJK_INCOME):
            for hit in pattern.finditer(text):
                if span := around.income(*hit.span(), hit.end(1)):
                    yield span
    if pattern := _PERSONAL_EVENTS.get(name):
        for hit in pattern.finditer(text):
            yield hit.span()
    if name == "money":
        yield from _spans(text, _matcher(financial_phrases(), False), words)
    if name == "family":
        for start, end in _spans(text, _matcher(kinship(), False), words):
            if not text.startswith("(", end) and _RELATION_LEAD.search(
                text[max(0, start - 96) : start]
            ):
                yield start, end


def _note_words(
    view: str, policy: Policy, talk: bool, plain: str, spans: dict[str, list[Span]] | None
) -> Recognition:
    """Match folded text while preserving the original case of fullwidth identifiers."""
    blanked, code, documents, cue = _blank_code(view)
    around = _Surroundings(blanked, code, documents, cue, policy.cues)
    values = _Values(plain) if _DIGIT.search(view) or "@" in view else None
    words = _words_of(view)
    changed = blanked != view
    signals: dict[str, tuple[str, ...]] = {}
    blanked_words = _words_of(blanked) if changed else words
    matched: dict[str, tuple[str, ...]] = {}
    for name, policy_class in policy.classes.items():
        if policy_class.talk_only and not talk:
            continue
        raw = _without_exceptions(view, policy_class.exceptions, False)
        raw_words = words if raw is view else _words_of(raw)
        if changed:
            own = _without_exceptions(blanked, policy_class.exceptions, False)
            own_words = blanked_words if own is blanked else _words_of(own)
        else:
            own, own_words = raw, raw_words
        title = _NOTE_TITLE_PATTERNS.get(name)
        builtin = _NOTE_LABELS.get(name, ())
        reasons: dict[str, None] = {}
        keys = _note_hits(
            name,
            reasons,
            (raw, raw_words),
            (own, own_words),
            policy_class,
            title,
            around,
            values,
            builtin,
            spans.setdefault(name, []) if spans is not None else None,
        )
        for start, end in _event_spans(name, own, own_words, around):
            signal = around.person(name, start, end, strong=True)
            if not signal:
                continue
            reasons["relation" if name == "family" else signal] = None
            keys.append(_SPACE_RUN.sub(" ", own[start:end].lower()).strip())
            if spans is not None:
                spans[name].append((start, end))
        if values is not None and name in values.families:
            reasons["value"] = None
            keys.extend(values.families[name])
        if reasons:
            signals[name] = tuple(reasons)
        if keys:
            matched[name] = tuple(dict.fromkeys(from_utf16_view(key) for key in keys))
    return Recognition(frozenset(matched), matched, signals)


def _words_of(text: str) -> frozenset[str]:
    return frozenset(word.lower() for word in _TOKEN.findall(text))


def _united(found: Iterable[Recognition]) -> Recognition:
    """Several readings as one: every class any of them found, each with all its strings."""
    rules: set[str] = set()
    additions: set[str] = set()
    status = local_semantic.SemanticResult()
    matched: dict[str, dict[str, None]] = {}
    reasons: dict[str, dict[str, None]] = {}
    for one in found:
        rules.update(one.rule_classes)
        additions.update(one.semantic.labels)
        if status.status == "disabled" or (
            status.status == "available" and one.semantic.status != "disabled"
        ):
            status = one.semantic
        for name, keys in one.matched.items():
            matched.setdefault(name, {}).update(dict.fromkeys(keys))
        for name, signals in one.signals.items():
            reasons.setdefault(name, {}).update(dict.fromkeys(signals))
    return Recognition(
        frozenset(rules | additions),
        {name: tuple(keys) for name, keys in matched.items()},
        {name: tuple(keys) for name, keys in reasons.items()},
        semantic=replace(status, labels=frozenset(additions - rules)),
    )


def recognize_topic(topic: str, policy: Policy) -> Recognition:
    """A topic uses both word boundaries, with the secret predicate for note fields."""
    return _united(
        [
            _words(topic, policy, "label", False),
            recognize(topic, policy, "note", use_semantic=False),
        ]
    )


def note_fields(
    text: str,
    policy: Policy,
    *,
    source: str | None = None,
    topics: Iterable[str] = (),
    use_semantic: bool = True,
) -> Iterator[tuple[str, Recognition]]:
    """Keep the field with each match so a refusal can identify its cause."""
    yield "text", recognize(text, policy, "note", use_semantic=use_semantic)
    if source is not None:
        yield "source", recognize(source, policy, "note", use_semantic=use_semantic)
    for topic in topics:
        yield "topics", recognize_topic(topic, policy)


def recognize_note(
    text: str,
    policy: Policy,
    *,
    source: str | None = None,
    topics: Iterable[str] = (),
    use_semantic: bool = True,
) -> Recognition:
    """Each caller-controlled field is recognized separately; a hit in any field counts."""
    return _united(
        match
        for _, match in note_fields(
            text, policy, source=source, topics=topics, use_semantic=use_semantic
        )
    )
