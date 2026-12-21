# セキュリティポリシー / Security Policy

[English follows Japanese.](#english)

## 脆弱性の報告

**脆弱性は公開の issue に書かないでください。**

GitHub の [Private Vulnerability Reporting](../../security/advisories/new)（リポジトリの「Security」タブ →「Report a vulnerability」）から報告してください。報告はメンテナにだけ見えます。

書いてほしいこと：

- 影響を受ける版（イメージのタグ、またはコミット）
- 再現の手順（最小の SQL・リクエスト・設定）
- 想定される影響（読めてはいけないデータが読める、DB に書き込める、など）
- 構成（同梱の DB か既存の DB か・RDS かどうか・認証の種類）

報告に、実際の利用者のデータ・パスワード・API キーを含めないでください。

画面の「エラーの報告」（エラーの画面の［送る］）は、脆弱性の窓口ではありません。中身は決まった欄だけで、再現の手順や影響を書けず、振り分けの途中で AI の一次の見立てを通ります。脆弱性かもしれないと思ったら、上の窓口から報告してください。エラーの報告のうち、認証・SQL のサンドボックス・権限に関わりそうなものは、メンテナがこの窓口と同じ扱いにします（AI に渡しません）。

## 報告の後の流れ

| 段階 | 目安 |
|---|---|
| 受け取ったことの返事 | 7 日以内 |
| 再現の確認と深刻度の判断 | 返事の後、できるだけ早く |
| 修正の版と GitHub Security Advisory の公開 | 深刻度による。重大なものは修正を先に出す |

- 修正の版を出すまで、報告の内容は公開しません。報告した人にも、それまでは公開を控えてもらうようお願いします
- 報告した人の名前は、希望があれば Advisory とリリースノートに載せます
- この窓口に来た報告は、AI に自動では渡しません

## 対象の版

正式公開（v0.1）までは、**最新のリリースだけ**を修正の対象にします。古い版への修正の取り込み（バックポート）はしません。

## 対象の範囲

対象：

- このリポジトリのコア（api・webui・tile-server・shared・migrate）
- 同梱の docker compose の既定の構成

対象外（報告は歓迎しますが、脆弱性としては扱わないことがあります）：

- 地域パック（`plugins/` の外にある別のリポジトリ）。それぞれのリポジトリに報告してください
- 手引き（[docs/guide/](docs/guide/)）に制約として書いているもの（認証なしのタイル・接続ロールの権限の設定など）
- 管理者が自分で弱めた設定（認証を `none` にする、署名の無いパックを許可する、など）

---

<a id="english"></a>

## Reporting a vulnerability

**Please do not report vulnerabilities in public issues.**

Use GitHub's [Private Vulnerability Reporting](../../security/advisories/new) (the "Security" tab → "Report a vulnerability"). Only the maintainers can see the report.

Please include the affected version, steps to reproduce (minimal SQL, requests or configuration), the expected impact, and your setup (bundled or existing DB, RDS or not, authentication type). Do not include real user data, passwords or API keys.

The in-app error report (the Send button on an error screen) is not a vulnerability channel: it carries a fixed set of fields, has no room for reproduction steps or impact, and passes through an AI first look during triage. If you think you found a vulnerability, use the channel above. Error reports that touch authentication, the SQL sandbox or permissions are handled like reports to this channel and are not passed to an AI.

## What happens next

- We aim to acknowledge your report within 7 days.
- We will not disclose the report until a fixed release is available, and ask you to do the same.
- With your permission, we credit you in the advisory and the release notes.
- Reports sent through this channel are never passed to an AI automatically.

## Supported versions

Until the first public release (v0.1), only the latest release receives security fixes. No backports.

## Scope

In scope: the core of this repository (api, webui, tile-server, shared, migrate) and the default docker compose setup.

Out of scope (reports are still welcome): regional plugin packs hosted in separate repositories, limitations documented in the guides ([docs/guide/](docs/guide/)), and settings an administrator weakened on purpose (e.g. `none` authentication, allowing unsigned packs).
