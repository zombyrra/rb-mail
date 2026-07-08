# RBMail

RBMail is a small CLI for sending email from multiple accounts with a simple workflow:

- manage sender accounts in a JSON config file
- send mail from any saved account
- verify SMTP/IMAP connectivity before use
- optionally save sent messages back to the account's Sent folder

## Prerequisites

- Node.js 18+
- Windows for encrypted passwords (Windows DPAPI is used by default)

## Quick Start

1. Install dependencies

```bash
npm install
```

2. Copy the example config to a working config file.

```bash
Copy-Item config.example.json config.json
```

3. Open `config.json` and fill in your real account credentials manually.

4. Verify accounts:

```bash
node rbmail.mjs accounts
node rbmail.mjs verify --from default
```

5. Send a test email:

```bash
node rbmail.mjs --from default --to "you@company.com" --subject "RBMail Test" --body "Hello from RBMail"
```

## Project layout

- `rbmail.mjs` - main CLI
- `rbmail.ps1` - PowerShell legacy wrapper
- `bin/rbmail.cmd` - Windows wrapper for the CLI binary entrypoint
- `config.example.json` - safe template users can copy and fill in
- `package.json` - project metadata and dependencies

## Config path behavior

- If `config.json` exists in the current directory, RBMail uses it.
- If only `config.example.json` exists, RBMail prefers `./config.json` for first setup.
- If neither exists, RBMail falls back to `%USERPROFILE%\\.restorebase-mail\\config.json`.
- You can also force any location with:

```bash
set RBMAIL_CONFIG=path\to\config.json
```

## Manual credentials note

This repo does not include real credentials. Add yours directly in `config.json` after copying
`config.example.json`. Keep credentials out of git history.

For the same reason, `config.json` is ignored by git and should never be committed.

## Commands you can use

```bash
node rbmail.mjs accounts
node rbmail.mjs account show default
node rbmail.mjs verify --all
node rbmail.mjs send --from default --to "friend@example.com" --subject "Hello" --body "Test"
node rbmail.mjs account add work --email work@example.com --password-stdin
```

## Create a GitHub repository

After cloning or copying this folder, initialize git and push it to GitHub:

```bash
git init
git add .
git commit -m "Initial RBMail release"
git branch -M main
git remote add origin https://github.com/<your-username>/rb-mail.git
git push -u origin main
```

