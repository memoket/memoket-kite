# KITE を日本語で試す

「桜町の説明会、火曜から金曜に変更になったよ」

この一言をメモに残したあと、次の担当者には金曜の予定を伝えたい。一方で、古い案内状に火曜と書いてある理由も後から確認したい。架空の説明会を例に、KITE で**今の決定**と**変更の履歴**をどう読み分けるか試します。

## ターミナルで試す

macOS のターミナルで `python3 --version` を確認してください。[KITE 2.0.1](https://github.com/memoket/memoket-kite/releases/tag/v2.0.1) には Python 3.10 以上が必要です。たとえば `python3.14` を使うなら、下の `py=python3` を `py=python3.14` に変更してください。

プロジェクトごとに pyenv で Python を切り替えている方は、バージョンを確認したフォルダでそのまま実行してください。別のフォルダに移ると、同じ `python3` でも違うバージョンが起動することがあります。

UTF-8 のターミナルで次のブロックをまとめて実行します。日本語が文字化けしないよう、丸括弧の中だけ Python の入出力を UTF-8 に指定しています。macOS の zsh と Bash で、Python 3.10.20 と 3.14.5 を使って確認しました。インストールにはネット接続が必要です。モデルの API キーやエージェントの設定は不要です。開発中の KITE を誤って読み込まないよう、この例の中だけ `PYTHONPATH` の指定を外します。

仮想環境、練習用のプロジェクト、メモの保存先を一時フォルダにまとめます。手元のメモは使いません。通常の終了時と Ctrl+C で中断したときに、一時フォルダを削除するようにしています。端末を強制終了すると、フォルダが残ることがあります。pip のインストール先を指定する設定が見つかった場合は、別のフォルダに書き込まないようにインストール前に止まります。

```sh
(
  set -euo pipefail
  py=python3
  unset PYTHONPATH
  export PYTHONIOENCODING=utf-8
  "$py" -c '
import sys
if sys.version_info < (3, 10):
    sys.exit(f"Python 3.10 以上が必要です。現在は {sys.version.split()[0]} です。")
'
  demo=$(mktemp -d)
  trap 'rm -rf -- "$demo"' EXIT
  trap 'exit 130' INT
  unset KITE_MEMORY
  export KITE_HOME="$demo/data"
  mkdir "$demo/project"
  "$py" -I -m venv "$demo/venv"
  cd "$demo/project"
  keys=$("$demo/venv/bin/python" -m pip config list | cut -d= -f1)
  if printf '%s\n' "$keys" | grep -E '^(global|install|:env:)\.(target|prefix|root|user|python)$'; then
    echo 'pip の上記の設定を確認してください。KITE はまだインストールしていません。' >&2
    exit 1
  fi
  "$demo/venv/bin/python" -m pip install -q "memoket-kite==2.0.1"
  kite="$demo/venv/bin/kite"

  saved=$("$kite" remember "桜町の説明会は火曜日に開く。" \
    --kind decision --source file:plan.md)
  old_id=$(printf '%s\n' "$saved" | awk '$1 == "stored" {print $2}')
  test -n "$old_id"
  "$kite" remember "桜町の説明会は金曜日に変更した。" \
    --kind decision --source file:review.md --supersedes "$old_id"

  echo '【今の決定】'
  "$kite" recall 説明会
  echo '【変更の履歴】'
  "$kite" history "$old_id"
  echo '【火曜日で検索】'
  "$kite" recall 火曜日
)
```

「pip の上記の設定を確認してください」と表示されたら、表示された項目が設定されていない環境で試してください。たとえば `:env:.target` は環境変数 `PIP_TARGET` を指します。設定名だけを確認するため、`PIP_USER=false` でも止まります。会社の端末では、管理者の指定を確認してください。

## どこを確認するか

| 操作 | 実行時に返った本文 |
| --- | --- |
| 今の決定を検索 | 桜町の説明会は金曜日に変更した。 |
| 古い ID から履歴を確認 | 桜町の説明会は火曜日に開く。 → 桜町の説明会は金曜日に変更した。 |
| 「火曜日」で検索 | 桜町の説明会は金曜日に変更した。 |

最初のメモを保存すると ID が返ります。金曜のメモに `--supersedes` でその ID を指定すると、火曜のメモは履歴に残ります。火曜に準備会、金曜に説明会があるなら、両方とも有効な予定なので別々に保存します。

`file:plan.md` と `file:review.md` は自分で付けた出典のラベルです。ファイルを読み込んだり、実際のカレンダーを変更したりする処理はありません。

## 「火曜日」で金曜日が出るのはなぜ？

2.0.1 の[検索処理](https://github.com/memoket/memoket-kite/blob/v2.0.1/src/memoket_kite/core/algebra.py#L31-L46)は、連続する漢字を二文字ずつ切り出します。「火曜日」は「火曜」「曜日」、「金曜日」は「金曜」「曜日」。共通する「曜日」が検索に使われます。

そこで、検索結果が何件あったかに加えて、**どの ID が返ったか**を確認します。最後の検索で返るのは金曜のメモと同じ ID です。火曜の古い ID は履歴の中で確認できます。

## エージェント同士で共有するには

ここまで試したのは、自分でメモを保存して読む操作です。Claude Code と Codex で同じプロジェクトのメモを共有する場合は、[エージェントの接続手順](https://github.com/memoket/memoket-kite/blob/v2.0.1/docs/agent-memory.md#quick-start)を参照してください。

練習用の環境はすでに削除されています。ここからは、普段使う仮想環境 `.venv` に `memoket-kite[mcp]==2.0.1` を入れた場合の例です。`.venv` のあるフォルダで、まず登録予定を確認します。

```sh
.venv/bin/kite setup claude codex --print
```

インストール前に別の環境の `kite` を実行していると、シェルがその場所を覚えていることがあります。手元の Bash と zsh では、`kite` とだけ指定すると、MCP が入っていない方の環境が登録予定に出ました。表示された起動コマンドが意図した環境を指すか確認してください。2.0.1 の [`--print` は MCP の有無を確認する前に終了します](https://github.com/memoket/memoket-kite/blob/v2.0.1/src/memoket_kite/agent/hosts/agents.py#L485-L493)。この段階ではまだ登録も接続もしていません。

接続後は、片方で架空の決定を保存し、もう片方で本文と出典を確認してみてください。読み手によっては本文が伏せられる場合もあります。会話からの情報抽出や、取り出したメモを使ってエージェントが回答する際には、設定したモデルの提供先に内容が送られることがあります。

## 「テスト」で検索しても見つからないとき

「このプロジェクトのテストはpytestで実行する。」という決定を保存しても、2.0.1 の `kite recall テスト` は `no matching notes` を返しました。カタカナだけの「テスト」からは検索語が作られないためです。本文にある「実行」で検索すると、保存した決定と同じ ID が返りました。

MCP で「テスト」という表記を探すなら、`kite_memory` の [`query`](https://github.com/memoket/memoket-kite/blob/v2.0.1/docs/agent-memory.md#query-with-a-plan) に次の引数を渡せます。事前にタグを付ける必要はありません。

```json
{"plan":{"where":{"kind":["decision"],"grep":"テスト"}}}
```

`grep` は出典も検索します。たとえば、朝礼の時刻を決めたメモも、出典が `file:テスト/朝礼.md` なら候補に入ります。本文に「テスト」と書かれた決定を探すときは、返ってきた `text` を確認してください。

[GitHub で KITE を開く](https://github.com/memoket/memoket-kite)
