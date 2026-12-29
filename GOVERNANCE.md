# kazamap の運営 / Governance

[English follows Japanese.](#english)

この文書は、kazamap を誰がどう決めているか、利用者に何を約束するかを書いたものです。

## 決める人

kazamap はメンテナが方針を決める形（BDFL）で運営しています。権限は集中させ、参加（issue・相談）は開いておきます。

| 役割 | 人 |
|---|---|
| メンテナ（最終的な判断） | Tasuku Kazama（[@tasukaz](https://github.com/tasukaz)） |

共同メンテナを増やすときは、この表を更新し、リリースノートで知らせます。

## 参加の形：issue だけを受け付けます

外部の方のプルリクエストは受け付けていません（[CONTRIBUTING.md](CONTRIBUTING.md)）。

kazamap は利用者のデータベースの上で動くソフトウェアです。外から書かれたコードを受け入れる限り、時間をかけて信頼を得てから弱いコードを紛れ込ませる手口（xz の件など）を、構造の上で防ぎ切れません。そこで、コードが入る経路そのものをなくし、実装はメンテナと、メンテナが起動したエージェントだけが行います。

その代わり、バグの報告・要望・設計への意見は、すべて issue で受け付けます。issue を上げてくれた方の名前は、対応したリリースのリリースノートに載せます。

## fork は自由です

PR を受け付けないのは、こちらに入るコードの経路を閉じるためで、kazamap を変えることを止めるためではありません。

fork と PR のマージでは、コードに責任を持つ人が違います。fork はその人のコピーで、その人の責任で動かすものです。PR をマージすると、そのコードは公式のバージョンに入り、利用者が「kazamap だから」と信じて自分のデータベースの上で動かすことになります。その責任はメンテナが負うので、公式のバージョンに入れるものはメンテナが自分で書いて選びます。「誰でもコピーして変えてよい」ことと「公式のバージョンに入れるものは選ぶ」ことは、両立します。

- **fork して、自由に直したり、足したり、組み込んだり、売ったりしてください。** 許可も連絡も要りません（[Apache License 2.0](LICENSE) の条件を守ってもらえれば十分です）
- fork で作ったものを、こちらに戻す必要はありません。こちらに取り込んでほしいものがあれば、issue で「こういう変更をした」と知らせてもらえれば、メンテナが自分で実装するかを判断します
- 名前だけは区別してください。fork を「kazamap」として公式のバージョンと誤解されないようにしてください（下の「名前」）

## 決め方

- 使う人に要る設計の説明（なぜそうなっているかを含めて）は、手引き（[docs/guide/](docs/guide/)）に書きます
- 大きな変更（設定の形・API・ライセンス・この文書）は、決める前に issue で案を出し、意見を受け付けます
- 判断は公開の場（issue、Discussions を開いたらそちら）で行い、非公開の取り決めで方針を変えません

## 応答の目安

| 対象 | 目安 |
|---|---|
| 新しい issue の一次所感（AI による要約と提案ラベル） | 作成されたとき |
| メンテナのトリアージ（対応するか・優先度） | 週に 1 回 |
| 対応しないと決めた issue | 理由を書いて閉じます |
| 脆弱性の報告 | 7 日以内に返事（[SECURITY.md](SECURITY.md)） |

メンテナが少ない間は、目安どおりにいかないことがあります。遅れるときは issue で知らせます。

## 利用者への約束

### ライセンスを source-available に変えません

kazamap は [Apache License 2.0](LICENSE) で公開しています。

- **将来のバージョンも、OSI（Open Source Initiative）が承認したオープンソースのライセンスで公開します。** SSPL・BSL・RSAL のような、利用の形を制限する source-available のライセンスには変えません
- すでに公開したバージョンのライセンスは取り消せません。どのバージョンも、そのバージョンのライセンスのとおりに使い続けられます
- ライセンスを変える必要が出たときは、少なくとも 90 日前に issue で案を出し、理由を説明します

外部のコードを受け付けていないので、kazamap の著作権はメンテナの手元にまとまっています。これは技術的には、ライセンスを一方的に変えられる立場にあるということです。だからこそ、この約束を文書にしておきます。この節は、弱める方向には変えません。

### 囲い込みをしません

- **自分の環境で動かすこと（self-host）を第一に扱います。** ホスティングされたバージョンを使わなくても、すべての機能が使えるようにします
- **既定では、外に何も送りません。** エラーの報告などを外に送るのは、管理者がセットアップで選んだときだけです
- **勝手に更新しません。** 新しいバージョンは [GitHub Releases](https://github.com/kazamap-hq/kazamap/releases) で知らせます。リポジトリの Watch で Custom → Releases を選ぶと通知を受け取れます。上げるかどうかは管理者が決めます
- セキュリティの修正を含むバージョンは、リリースノートにその旨を書き、GitHub Security Advisory と X（[@kazamap_hq](https://x.com/kazamap_hq)）でも知らせます
- データは利用者のデータベースに置き、kazamap だけが読める形にはしません

### 依存のライセンスを見張ります

同梱するものや既定の構成が引くもののライセンスを棚卸しし、依存がライセンスを変えたときは、OSI 承認のライセンスのものに置き換えます（2026 年に、ライセンスが変わった Redis を Valkey に替えました）。

## 名前（商標）

「kazamap」の名前とロゴの使い方は、[TRADEMARKS.md](TRADEMARKS.md) に書いています。コードは Apache 2.0 で自由に使えますが、名前を使って公式のバージョンと誤解させることは控えてください。

## メンテナが続けられなくなったら

- issue とリリースノートで知らせ、リポジトリを読み取り専用（archive）にして残します
- コードは Apache 2.0 なので、誰でもフォークして続けられます。名前を引き継ぐ相手がいれば、その旨も知らせます

## この文書の変更

この文書を変えるときは、事前に issue で案を出し、変更をリリースノートに載せます。

---

<a id="english"></a>

## Who decides

kazamap is run under a BDFL model: decisions are concentrated, participation (issues and discussion) is open.

| Role | Person |
|---|---|
| Maintainer (final decisions) | Tasuku Kazama ([@tasukaz](https://github.com/tasukaz)) |

If co-maintainers are added, this table will be updated and announced in the release notes.

## How to take part: issues only

We do not accept pull requests from outside contributors ([CONTRIBUTING.md](CONTRIBUTING.md)). kazamap runs on top of your database. As long as outside code is accepted, attacks that build trust over time and then slip in weakened code (as in the xz incident) cannot be ruled out structurally. We remove that path entirely: only the maintainers, and agents started by the maintainers, write code.

Bug reports, feature requests and design feedback are all welcome as issues. Reporters are credited in the release notes.

## Forks are welcome

Not accepting pull requests closes the path for code coming *in*; it does not stop anyone from changing kazamap.

A fork and a merged pull request differ in who is responsible for the code. A fork is your own copy, run at your own responsibility. A merged pull request becomes part of the official release, which people run on top of their databases because they trust kazamap; the maintainer carries that responsibility, so the maintainer writes and chooses what goes into it. "Anyone may copy and change it" and "the official release is curated" are compatible.

- **Fork it and modify, extend, embed or sell it as you like.** No permission or notice is needed beyond the terms of the [Apache License 2.0](LICENSE).
- You do not have to send your changes back. If you would like something upstreamed, describe the change in an issue and the maintainer will decide whether to implement it.
- Please keep the name distinct, so that a fork is not mistaken for an official kazamap release (see "Name and trademarks").

## How decisions are made

- The design that users need to know, including the reasons behind it, is explained in the guides ([docs/guide/](docs/guide/)).
- Major changes (configuration format, APIs, licensing, this document) are proposed in an issue before they are decided.
- Decisions are made in public, not through private arrangements.

## Response targets

| Item | Target |
|---|---|
| AI summary and suggested labels on new issues | When the issue is opened |
| Triage by the maintainer | Weekly |
| Issues we decide not to address | Closed with a reason |
| Vulnerability reports | Acknowledged within 7 days ([SECURITY.md](SECURITY.md)) |

With a small team these targets may slip; we will say so in the issue when they do.

## Our commitments

### We will not move to a source-available license

kazamap is licensed under the [Apache License 2.0](LICENSE).

- **Future releases will always be published under an OSI-approved open source license.** We will not switch to source-available licenses such as SSPL, BSL or RSAL.
- Licenses of releases already published cannot be revoked; every release remains usable under its own license.
- If a license change ever becomes necessary, we will propose it in an issue at least 90 days in advance and explain why.

Because we do not accept outside code, copyright in kazamap is concentrated with the maintainer, which technically makes a unilateral license change possible. That is exactly why this commitment is written down. This section will never be changed to weaken it.

### No lock-in

- **Self-hosting is first-class.** Every feature works without a hosted service.
- **Nothing is sent out by default.** Error reports and the like are sent only if an administrator opts in during setup.
- **No automatic updates.** New releases are announced on [GitHub Releases](https://github.com/kazamap-hq/kazamap/releases); watch the repository with Custom → Releases to be notified. Administrators decide whether to upgrade.
- Releases that contain security fixes say so in the release notes, and are also announced through a GitHub Security Advisory and on X ([@kazamap_hq](https://x.com/kazamap_hq)).
- Your data stays in your database, in a form other tools can read.

### Watching our dependencies' licenses

We keep an inventory of the licenses of everything we bundle or pull by default. If a dependency moves away from open source, we replace it with an OSI-licensed alternative (in 2026 we replaced Redis with Valkey for this reason).

## Name and trademarks

Use of the "kazamap" name and logo is described in [TRADEMARKS.md](TRADEMARKS.md). The code is free to use under Apache 2.0, but please do not use the name in a way that suggests an official release.

## If the maintainer can no longer continue

We will announce it in an issue and the release notes and archive the repository. The code is Apache 2.0, so anyone can fork it and carry on; if someone takes over the name, we will announce that too.

## Changes to this document

Changes to this document are proposed in an issue beforehand and listed in the release notes.
