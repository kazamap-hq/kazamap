# kazamap の名前の使い方 / Trademark Policy

[English follows Japanese.](#english)

kazamap のコードは [Apache License 2.0](LICENSE) で、誰でも自由に使えます。ただし Apache 2.0 は名前（商標）の使用までは許していません（第 6 条）。この文書は、「kazamap」の名前とロゴをどう使ってよいかを書いたものです。

名前を守る目的は一つだけです。**利用者が「これは kazamap だ」と信じて自分のデータベースの上で動かすものが、本当に kazamap であるようにすること。** kazamap について話したり、広めたり、一緒に使うものを作ったりするのを妨げるつもりはありません。

> 「kazamap」は日本で商標を出願済みです（商願2026-146668、2026 年 12 月・第 9 類と第 42 類）。出願人はメンテナで、kazamap を運営する会社ができたら、その会社に移します。

## 自由に使ってよいもの（許可も連絡も要りません）

- **事実を説明するとき**：「kazamap を使っています」「kazamap で作った地図」「kazamap と比べると」のように、kazamap のことを話す・書く
- **互換であることを書く**：本当に互換なら、「kazamap 互換」「kazamap の API に対応」のように説明として書いて構いません（製品名の中心にはしないでください。下の「控えてほしいもの」）。kazamap が互換テストを公開した後は、それを通ることを目安にしてください
- **kazamap を指すためにロゴを載せる**：記事・スライド・比較表・連携先の一覧などで、kazamap を指すためにロゴを変えずに載せる
- **記事・本・教材・動画・勉強会・ユーザ会**：「kazamap 入門」「kazamap もくもく会」のように、題名に入れても構いません
- **公式のバージョンをそのまま配る・動かす**：公式のリリースやイメージを、本体のコードを変えずに配布したり、自分や顧客の環境で動かしたりするときに「kazamap」と呼ぶ。設定・プラグイン・地域パック・スタイルを足しても「そのまま」です（下の「変更したバージョンについて」）
- **「Powered by kazamap」の表示**：kazamap を使ったサービスや製品に、「Powered by kazamap」や「kazamap を使用」と書く・バッジを付ける（下の「Powered by kazamap」）
- **一緒に使うものの名前**：地域パック・プラグイン・ツール・ライブラリを「kazamap 用」「〇〇 for kazamap」「`kazamap-plugin-〇〇`」のように名付ける。公式のものでなければ、README などに「kazamap の公式のものではありません」と書いてください
- **公式のバージョンをそのままホスティングする事業**：「〇〇社の kazamap ホスティング」のように、自社の名前と並べて説明する。設定・プラグイン・地域パック・スタイルを足したり、公式の修正を先に当てたりしても構いません

## 控えてほしいもの（使いたいときは issue で相談してください）

- **変更したバージョン（fork）を「kazamap」と名乗る**：fork は自由ですが（[GOVERNANCE.md](GOVERNANCE.md)）、別の名前を付けてください。「kazamap をもとにした」「based on kazamap」と由来を書くのは構いません
- **製品・サービス・会社・ドメイン・アカウントの名前の中心に使う**：「kazamap Cloud」「kazamap Pro」「kazamap Compatible Server」「kazamap-japan.com」のように、公式のものと誤解されやすい名前
- **似た名前を使う**：「カザマップ」「kazamaps」「kazamap-ng」のように、kazamap と見間違えたり聞き間違えたりしやすい名前（fork や関連製品の名前も同じです）
- **公式・認定・パートナーを名乗る**：公式のパートナーや認定は、取り決めをした相手だけが名乗れます
- **ロゴを変える**：色・形・比率を変えたり、ほかのロゴと組み合わせたりしない（大きさを変えるのは構いません）
- **誤解を招く使い方**：kazamap が推薦・保証しているように見せる、kazamap の評判を落とす形で使う

迷ったら、「見た人が、公式のものだと思い込まないか」で判断してください。それでも迷ったら issue で聞いてください。

## Powered by kazamap

kazamap を使ったサービス・製品・導入先の組織は、「Powered by kazamap」の表示やバッジを自由に使えます。変更して使っている場合も、kazamap の上に作っていることが事実なら使えます。

使っていることを知らせてもらえれば、[ADOPTERS.md](ADOPTERS.md) と公式サイトで紹介します（任意のお願いで、義務ではありません）。

| バッジ | ファイル | 向いている場所 |
|---|---|---|
| ![Powered by kazamap](assets/logo/powered-by-kazamap.svg) | [`powered-by-kazamap.svg`](assets/logo/powered-by-kazamap.svg) | 明るい背景 |
| ![Powered by kazamap](assets/logo/powered-by-kazamap-dark.svg) | [`powered-by-kazamap-dark.svg`](assets/logo/powered-by-kazamap-dark.svg) | 暗い背景 |

ファイルを自分のサイトやリポジトリに置いて使ってください。大きさは自由に変えて構いませんが、色・形・比率は変えないでください。リンクは任意です。

```markdown
[![Powered by kazamap](powered-by-kazamap.svg)](https://kazamap.com)
```

```html
<a href="https://kazamap.com"><img src="powered-by-kazamap.svg" alt="Powered by kazamap" height="40"></a>
```

## 変更したバージョンについて

- 「変更したバージョン」とは、kazamap の**本体のコード**を書き換えたバージョンのことです。設定・プラグイン・地域パック・スタイル・テーマを足すこと、公式のリポジトリに入った修正を次のリリースより先に当てることは、変更に当たりません
- 変更したバージョンを配布したり、サービスとして提供したりするときは、kazamap の名前とロゴを外し、別の名前を付けてください
- コードの中の `kazamap` という識別子（パッケージ名・スキーマ名・環境変数など）まで書き換える必要はありません。利用者に見える名前（製品名・画面のタイトル・ロゴ・イメージの名前）を変えてもらえれば十分です
- Apache 2.0 の条件（LICENSE と NOTICE を残す、変更したことを示す）は守ってください

## 連絡先

名前の使い方の相談は、issue で受け付けます。

成りすましや誤解を招く使い方の通報、公開の場で話しにくい個別の相談は、trademark@kazamap.com にメールしてください。

---

<a id="english"></a>

## kazamap Trademark Policy

kazamap's code is licensed under the [Apache License 2.0](LICENSE) and is free for anyone to use. Apache 2.0 does not, however, grant permission to use the project's name or logo (Section 6). This document explains how you may use the name "kazamap" and its logo.

We protect the name for one reason only: **when people run something on top of their database because they trust it is kazamap, it should really be kazamap.** We do not want to get in the way of anyone talking about kazamap, promoting it, or building things that work with it.

> An application to register "kazamap" as a trademark has been filed in Japan (application no. 2026-146668, December 2026, Classes 9 and 42). The applicant is the maintainer; the mark will be transferred to the company that runs kazamap once it is established.

## Uses that need no permission

- **Stating facts**: "we use kazamap", "a map built with kazamap", "compared with kazamap".
- **Stating compatibility**: if something really is compatible, you may say so descriptively ("kazamap-compatible", "supports the kazamap API"), but not as the core of a product name (see below). Once kazamap publishes a compatibility test suite, passing it is the yardstick.
- **Showing the logo to refer to kazamap**, unaltered, in articles, slides, comparison tables or lists of integrations.
- **Articles, books, teaching material, videos, meetups and user groups**, including in titles ("Getting started with kazamap", "kazamap Tokyo meetup").
- **Distributing or running unmodified official releases** and calling them kazamap, for yourself or for your customers. Adding configuration, plugins, regional packs or styles still counts as unmodified (see "Modified versions").
- **"Powered by kazamap"** on services and products built with kazamap (see below).
- **Naming things that work with kazamap**: regional packs, plugins, tools and libraries named "for kazamap", "X for kazamap" or `kazamap-plugin-x`. If it is not official, please say so in its README.
- **Hosting unmodified official releases as a business**, described alongside your own name ("kazamap hosting by Example Inc."). Adding configuration, plugins, regional packs or styles, or applying official fixes ahead of a release, is fine.

## Uses we ask you to avoid (open an issue if you want to discuss)

- **Calling a modified version (a fork) "kazamap"**. Forks are welcome ([GOVERNANCE.md](GOVERNANCE.md)), but please give yours a different name. Saying it is "based on kazamap" is fine.
- **Using the name as the core of a product, service, company, domain or account name** in a way that suggests it is official ("kazamap Cloud", "kazamap Pro", "kazamap Compatible Server", "kazamap-japan.com").
- **Using confusingly similar names**, such as "カザマップ", "kazamaps" or "kazamap-ng" (this applies to forks and related products too).
- **Claiming to be official, certified or a partner** without an agreement with us.
- **Altering the logo** (colours, shape, proportions, or combining it with other marks). Resizing is fine.
- **Misleading uses**, such as implying endorsement or using the name in a way that harms its reputation.

When in doubt, ask yourself: "Would someone seeing this assume it is official?" If you are still unsure, open an issue.

## Powered by kazamap

Services, products and organizations that use kazamap may freely display "Powered by kazamap" or the badge, including when they run a modified version, as long as it really is built on kazamap. If you let us know, we will list you in [ADOPTERS.md](ADOPTERS.md) and on the website (optional, never required).

| Badge | File | Best on |
|---|---|---|
| ![Powered by kazamap](assets/logo/powered-by-kazamap.svg) | [`powered-by-kazamap.svg`](assets/logo/powered-by-kazamap.svg) | Light backgrounds |
| ![Powered by kazamap](assets/logo/powered-by-kazamap-dark.svg) | [`powered-by-kazamap-dark.svg`](assets/logo/powered-by-kazamap-dark.svg) | Dark backgrounds |

Copy the file to your own site or repository. You may use it at any size, but do not change its colours, shape or proportions. The link is optional.

```markdown
[![Powered by kazamap](powered-by-kazamap.svg)](https://kazamap.com)
```

```html
<a href="https://kazamap.com"><img src="powered-by-kazamap.svg" alt="Powered by kazamap" height="40"></a>
```

## Modified versions

- A "modified version" is one in which kazamap's **core code** has been changed. Adding configuration, plugins, regional packs, styles or themes, or applying fixes already merged into the official repository ahead of the next release, does not count as a modification.
- If you distribute a modified version or offer it as a service, remove the kazamap name and logo and use a different name.
- You do not need to rename internal identifiers such as package names, schema names or environment variables. Changing the user-facing name (product name, page titles, logo, image names) is enough.
- Please follow the terms of Apache 2.0 (keep LICENSE and NOTICE, and state that you changed the files).

## Contact

Questions about using the name are welcome as issues.

To report impersonation or misleading use, or to discuss something you would rather not raise in public, email trademark@kazamap.com.
