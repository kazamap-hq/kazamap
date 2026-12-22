# kazamap への参加 / Contributing

[English follows Japanese.](#english)

## プルリクエストは受け付けていません

kazamap は「open source, not open contribution」の形で開発しています（SQLite と同じ形です）。**外部の方のプルリクエストは、内容にかかわらず閉じます。** 誤字の修正も同じです。

理由：

- 外から書かれたコードが入る経路をなくし、利用者の DB の上で動くソフトウェアとしての安全を保つため
- 著作権を一か所にまとめ、ライセンス（Apache 2.0）を将来にわたって明快に保つため

## そのかわり、issue を上げてください

バグの報告・機能の要望・ドキュメントの誤りは、すべて issue で受け付けます。実装はメンテナ（と、メンテナが起動するエージェント）が行います。

要望や設計への意見を書く前に、[設計の要約（英語 1 枚）](docs/design-overview.md)を読むと、kazamap の方針に沿った書き方が分かります。AI に issue を書かせるときは、この 1 枚を渡してください。

### バグの報告に書いてほしいこと

- 版（イメージのタグ、またはコミット）
- 何をしたら、何が起きたか。本来はどうなってほしかったか
- 再現の手順（最小の SQL・ファイル・設定）
- 構成（同梱の DB か既存の DB か・RDS かどうか・認証の種類・地域パック）
- エラーのコードやログ（下の「書かないでほしいもの」を消してから）

### 書かないでほしいもの

- パスワード・API キー・接続文字列・トークン
- 実際の利用者のデータ、個人情報
- **脆弱性**。[SECURITY.md](SECURITY.md) の窓口から報告してください

### issue の扱われ方

- issue は、まず AI が読んで要約と提案ラベルをコメントします。対応するか、優先度をどうするかは、メンテナが決めます
- メンテナが取り上げた issue は、メンテナ自身か、メンテナが起動したエージェントが実装します
- 対応しないと決めた issue は、理由を書いて閉じます
- issue を上げてくれた方の名前は、対応したリリースのリリースノートに載せます

### issue に書いた内容の扱い

issue に書いたコード片・設定・文章は、kazamap に取り込まれることがあります。issue を上げることで、その内容を [Apache License 2.0](LICENSE) のもとで kazamap に取り込むことに同意したものとします。他人のコードを貼るときは、出典とライセンスを書いてください。

## 地域パック

国ごとの地域パック（`plugins/`）は別のリポジトリで作られています。**地域パックのリポジトリはプルリクエストを受け付けます**（国ごとの知識が要るため。コードと SQL は許可リストの検査と段ごとのレビューで絞ります）。決まりはそれぞれのリポジトリの `CONTRIBUTING.md` にあります。作り方は [docs/plugins/](docs/plugins/) を見てください。独自のパックは、clone して自由に作れます。

## 質問・相談

使い方の質問や、設計についての相談も issue で受け付けます（Discussions を開いたら、そちらに移します）。

---

<a id="english"></a>

## We do not accept pull requests

kazamap is "open source, not open contribution" (the same model as SQLite). **Pull requests from outside contributors are closed regardless of their content**, including typo fixes. This keeps third-party code out of software that runs on top of your database, and keeps copyright and licensing (Apache 2.0) simple.

## Please open an issue instead

Bug reports, feature requests and documentation fixes are all welcome as issues. The maintainers (and agents started by the maintainers) do the implementation.

Before you write a request or an opinion on the design, [the design on one page](docs/design-overview.md) helps you write it in a form that fits kazamap. If an AI writes the issue for you, give it that page.

For bug reports, please include the version, what you did and what happened, steps to reproduce, your setup (bundled or existing DB, RDS or not, authentication type, regional packs) and any error codes or logs.

Do **not** include passwords, API keys, connection strings, tokens, real user data or personal information. Report **vulnerabilities** through [SECURITY.md](SECURITY.md), not in issues.

How issues are handled:

- An AI first reads each issue and posts a summary with suggested labels. The maintainers decide whether and how to act on it.
- Accepted issues are implemented by the maintainers or by agents they start.
- Issues we decide not to address are closed with a reason.
- Reporters are credited in the release notes of the release that addresses their issue.

By opening an issue, you agree that its contents (including code snippets) may be incorporated into kazamap under the [Apache License 2.0](LICENSE). If you paste someone else's code, please state its source and license.

Regional plugin packs live in separate repositories, and **those repositories do accept pull requests** (see the `CONTRIBUTING.md` of each pack). See [docs/plugins/](docs/plugins/) for how to build a pack.
