#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Dpapi, isPlatformSupported } from "@primno/dpapi";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";

const localConfigPath = path.resolve(process.cwd(), "config.json");
const legacyConfigPath = path.join(os.homedir(), ".restorebase-mail", "config.json");
const defaultConfigPath = fs.existsSync(localConfigPath) || fs.existsSync(path.resolve(process.cwd(), "config.example.json"))
  ? localConfigPath
  : legacyConfigPath;
const configPath = process.env.RBMAIL_CONFIG ? path.resolve(process.env.RBMAIL_CONFIG) : defaultConfigPath;

function usage() {
  return `RBmail

Usage:
  rbmail accounts
  rbmail account show <account-or-email>
  rbmail account add <name> --email <email> --password-stdin
  rbmail account update <account-or-email> [options]
  rbmail account set-password <account-or-email> --password-stdin
  rbmail account default <account-or-email>
  rbmail secure-config
  rbmail verify --from <account-or-email>
  rbmail send --from <account-or-email> --to <email> --subject <subject> --body <text>
  rbmail --account <account-or-email> <to> <subject> <body>

Examples:
  rbmail accounts
  rbmail account add leadgreeter --email support@leadgreeter.com --password-stdin
  rbmail account set-password leadgreeter --password-stdin
  rbmail account default cossy
  rbmail verify --from leadgreeter
  rbmail send --from leadgreeter --to person@example.com --subject "Hello" --body "Message"
  rbmail send --from support@restorebase.net --to person@example.com --subject "Hello" --file message.txt
  Get-Content message.txt -Raw | rbmail send --from cossy --to person@example.com --subject "Hello" --body-stdin
  rbmail -Account maison-sales person@example.com "Hello" "Message" -DryRun

Options:
  --from, --account, -a, -Account   Sending account name or email
  --to                              Recipient; repeat or comma-separate for multiple
  --cc                              CC recipient; repeat or comma-separate for multiple
  --bcc                             BCC recipient; repeat or comma-separate for multiple
  --subject, -s                     Subject line
  --body, -b                        Message body
  --body-stdin                      Read message body from stdin
  --file, -f                        Read message body from a file
  --attach                          Attachment path; repeat for multiple
  --html                            Treat body as HTML
  --no-save-sent                    Do not append a copy to the Sent folder
  --all                             With verify, check every account
  --email                           Email address for account add/update
  --password                        Password for account add/update; prefer --password-stdin
  --password-stdin                  Read password from stdin
  --smtp-host, --smtp-port          SMTP settings for account add/update
  --imap-host, --imap-port          IMAP settings for account add/update
  --sent-folder                     Sent folder name for account add/update
  --default                         Make an added/updated account the default
  --force                           Allow account add to replace an existing account
  --dry-run, -DryRun                Preview without sending
  --help, -h                        Show this help`;
}

function die(message, exitCode = 1) {
  console.error(message);
  process.exit(exitCode);
}

function readConfig({ create = false } = {}) {
  if (!fs.existsSync(configPath)) {
    if (create) {
      return {
        defaultAccount: "",
        accounts: {},
      };
    }
    die(`Mail config not found at ${configPath}.`);
  }

  const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
  const config = JSON.parse(raw);
  if (!config.accounts) {
    config.accounts = {};
  }
  return config;
}

function writeConfig(config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });

  if (fs.existsSync(configPath)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
    fs.copyFileSync(configPath, `${configPath}.bak-${stamp}`);
  }

  const tempPath = `${configPath}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, configPath);
}

function encryptPassword(value) {
  if (!isPlatformSupported) {
    die("Windows DPAPI is required to save encrypted passwords in config.json.");
  }

  const bytes = Buffer.from(String(value), "utf16le");
  return Buffer.from(Dpapi.protectData(bytes, null, "CurrentUser")).toString("hex");
}

function accountEntries(config) {
  if (!config.accounts) {
    return [["default", config]];
  }
  return Object.entries(config.accounts);
}

function listAccounts(config) {
  const defaultAccount = config.defaultAccount || "default";
  for (const [name, account] of accountEntries(config)) {
    const marker = name === defaultAccount ? " *" : "";
    console.log(`${name}${marker}\t${account.from || account.username}`);
  }
}

function findAccount(config, requested = "default") {
  let accountName = requested || "default";
  if (config.accounts && accountName === "default") {
    accountName = config.defaultAccount || "default";
  }

  if (!config.accounts) {
    return { name: "default", account: config };
  }

  if (config.accounts[accountName]) {
    return { name: accountName, account: config.accounts[accountName] };
  }

  const requestedLower = accountName.toLowerCase();
  const match = accountEntries(config).find(([, account]) =>
    [account.username, account.from].some((value) => String(value || "").toLowerCase() === requestedLower),
  );

  if (match) {
    return { name: match[0], account: match[1] };
  }

  const available = accountEntries(config).map(([name]) => name).join(", ");
  die(`Unknown mail account "${requested}". Available accounts: ${available}`);
}

function decryptPassword(value) {
  if (!value) {
    die("Selected account has no password configured.");
  }

  if (!/^[0-9a-f]+$/i.test(value) || value.length % 2 !== 0) {
    return value;
  }

  if (!isPlatformSupported) {
    die("This RBmail config uses Windows DPAPI passwords, but this platform is not supported.");
  }

  const decrypted = Buffer.from(Dpapi.unprotectData(Buffer.from(value, "hex"), null, "CurrentUser"));
  const encoding = decrypted.includes(0) ? "utf16le" : "utf8";
  return decrypted.toString(encoding).replace(/\0+$/g, "");
}

function passwordLooksEncrypted(value) {
  return typeof value === "string" && /^[0-9a-f]+$/i.test(value) && value.length % 2 === 0 && value.length >= 80;
}

function splitList(value) {
  if (!value) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap(splitList);
  }

  return String(value)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function readStdinIfAvailable() {
  if (process.stdin.isTTY) {
    return "";
  }

  return fs.readFileSync(0, "utf8");
}

function parseArgs(argv) {
  const options = {
    account: "default",
    to: [],
    cc: [],
    bcc: [],
    attachments: [],
    positional: [],
    saveSent: true,
    accountOptions: {},
  };

  const args = [...argv];
  if (args.length === 0) {
    return { command: "help", options };
  }

  let command = "send";
  const first = args[0].toLowerCase();
  if (["accounts", "list"].includes(first)) {
    command = "accounts";
    args.shift();
  } else if (first === "account") {
    args.shift();
    const subcommand = String(args[0] || "list").toLowerCase();
    if (["list", "accounts"].includes(subcommand)) {
      command = "accounts";
      args.shift();
    } else if (["show", "add", "update", "remove", "delete", "default", "set-password"].includes(subcommand)) {
      command = subcommand === "delete" ? "account:remove" : `account:${subcommand}`;
      args.shift();
    } else {
      command = "accounts";
    }
  } else if (["add-account", "account-add"].includes(first)) {
    command = "account:add";
    args.shift();
  } else if (["secure-config", "protect-config"].includes(first)) {
    command = "secure-config";
    args.shift();
  } else if (first === "verify") {
    command = "verify";
    args.shift();
  } else if (["send", "mail"].includes(first)) {
    command = "send";
    args.shift();
  } else if (["help", "--help", "-h", "/?"].includes(first)) {
    command = "help";
    args.shift();
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const lower = arg.toLowerCase();
    const readValue = () => {
      index += 1;
      if (index >= args.length) {
        die(`Missing value after ${arg}`);
      }
      return args[index];
    };

    if (["--help", "-h", "/?"].includes(lower)) {
      command = "help";
    } else if (["--list-accounts", "-listaccounts"].includes(lower)) {
      command = "accounts";
    } else if (["--from", "--account", "-a", "-account"].includes(lower)) {
      options.account = readValue();
    } else if (lower.startsWith("--from=") || lower.startsWith("--account=")) {
      options.account = arg.slice(arg.indexOf("=") + 1);
    } else if (["--sender", "-from"].includes(lower)) {
      options.sender = readValue();
    } else if (lower.startsWith("--sender=")) {
      options.sender = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--to") {
      options.to.push(readValue());
    } else if (lower.startsWith("--to=")) {
      options.to.push(arg.slice(arg.indexOf("=") + 1));
    } else if (lower === "--cc") {
      options.cc.push(readValue());
    } else if (lower.startsWith("--cc=")) {
      options.cc.push(arg.slice(arg.indexOf("=") + 1));
    } else if (lower === "--bcc") {
      options.bcc.push(readValue());
    } else if (lower.startsWith("--bcc=")) {
      options.bcc.push(arg.slice(arg.indexOf("=") + 1));
    } else if (["--subject", "-s"].includes(lower)) {
      options.subject = readValue();
    } else if (lower.startsWith("--subject=")) {
      options.subject = arg.slice(arg.indexOf("=") + 1);
    } else if (["--body", "-b"].includes(lower)) {
      options.body = readValue();
    } else if (lower.startsWith("--body=")) {
      options.body = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--body-stdin") {
      options.bodyStdin = true;
    } else if (["--file", "-f"].includes(lower)) {
      options.file = readValue();
    } else if (lower.startsWith("--file=")) {
      options.file = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--attach") {
      options.attachments.push(readValue());
    } else if (lower.startsWith("--attach=")) {
      options.attachments.push(arg.slice(arg.indexOf("=") + 1));
    } else if (lower === "--html") {
      options.html = true;
    } else if (lower === "--all") {
      options.all = true;
    } else if (lower === "--name") {
      options.name = readValue();
    } else if (lower.startsWith("--name=")) {
      options.name = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--email") {
      options.accountOptions.email = readValue();
    } else if (lower.startsWith("--email=")) {
      options.accountOptions.email = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--username") {
      options.accountOptions.username = readValue();
    } else if (lower.startsWith("--username=")) {
      options.accountOptions.username = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--password") {
      options.accountOptions.password = readValue();
    } else if (lower.startsWith("--password=")) {
      options.accountOptions.password = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--password-stdin") {
      options.accountOptions.passwordStdin = true;
    } else if (lower === "--smtp-host") {
      options.accountOptions.smtpHost = readValue();
    } else if (lower.startsWith("--smtp-host=")) {
      options.accountOptions.smtpHost = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--smtp-port") {
      options.accountOptions.smtpPort = Number(readValue());
    } else if (lower.startsWith("--smtp-port=")) {
      options.accountOptions.smtpPort = Number(arg.slice(arg.indexOf("=") + 1));
    } else if (lower === "--imap-host") {
      options.accountOptions.imapHost = readValue();
    } else if (lower.startsWith("--imap-host=")) {
      options.accountOptions.imapHost = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--imap-port") {
      options.accountOptions.imapPort = Number(readValue());
    } else if (lower.startsWith("--imap-port=")) {
      options.accountOptions.imapPort = Number(arg.slice(arg.indexOf("=") + 1));
    } else if (lower === "--sent-folder") {
      options.accountOptions.sentFolder = readValue();
    } else if (lower.startsWith("--sent-folder=")) {
      options.accountOptions.sentFolder = arg.slice(arg.indexOf("=") + 1);
    } else if (lower === "--default") {
      options.makeDefault = true;
    } else if (lower === "--force") {
      options.force = true;
    } else if (["--dry-run", "-dryrun"].includes(lower)) {
      options.dryRun = true;
    } else if (["--no-save-sent", "-nosavesent"].includes(lower)) {
      options.saveSent = false;
    } else if (arg.startsWith("-")) {
      die(`Unknown option: ${arg}`);
    } else {
      options.positional.push(arg);
    }
  }

  return { command, options };
}

function resolveMessage(options) {
  const positional = [...options.positional];

  if (options.to.length === 0 && positional.length > 0) {
    options.to.push(positional.shift());
  }

  if (!options.subject && positional.length > 0) {
    options.subject = positional.shift();
  }

  if (!options.body && positional.length > 0) {
    options.body = positional.join(" ");
  }

  if (!options.body && options.file) {
    options.body = fs.readFileSync(path.resolve(options.file), "utf8");
  }

  if (!options.body && (options.bodyStdin || !process.stdin.isTTY)) {
    options.body = readStdinIfAvailable();
  }

  options.to = splitList(options.to);
  options.cc = splitList(options.cc);
  options.bcc = splitList(options.bcc);

  if (options.to.length === 0) {
    die("Email recipient is empty. Pass --to or a recipient positional argument.");
  }

  if (!options.subject) {
    die("Email subject is empty. Pass --subject or a subject positional argument.");
  }

  if (!options.body) {
    die("Email body is empty. Pass --body, --file, a body positional argument, or pipe text into rbmail.");
  }

  return options;
}

function accountTarget(options, label = "account") {
  const target = options.name || options.positional[0];
  if (!target) {
    die(`Missing ${label}.`);
  }
  return target;
}

function printAccount(name, account, isDefault = false) {
  console.log(JSON.stringify({
    name,
    default: isDefault,
    from: account.from || "",
    username: account.username || "",
    smtpHost: account.smtpHost || "",
    smtpPort: account.smtpPort || "",
    imapHost: account.imapHost || "",
    imapPort: account.imapPort || "",
    sentFolder: account.sentFolder || "",
    password: account.password ? "[encrypted]" : "[missing]",
  }, null, 2));
}

function readPasswordInput(options, required = false) {
  if (options.accountOptions.passwordStdin) {
    const password = readStdinIfAvailable().trimEnd();
    if (!password && required) {
      die("No password was provided on stdin.");
    }
    return password || undefined;
  }

  if (options.accountOptions.password) {
    return options.accountOptions.password;
  }

  if (required) {
    die("Missing password. Use --password-stdin, or --password if you accept it appearing in shell history.");
  }

  return undefined;
}

function applyAccountOptions(account, accountOptions) {
  if (accountOptions.email) {
    account.from = accountOptions.email;
    account.username = accountOptions.email;
  }

  if (accountOptions.username) {
    account.username = accountOptions.username;
  }

  for (const key of ["smtpHost", "smtpPort", "imapHost", "imapPort", "sentFolder"]) {
    if (accountOptions[key] !== undefined) {
      account[key] = accountOptions[key];
    }
  }

  if (account.enableSsl === undefined) {
    account.enableSsl = true;
  }

  if (!account.smtpHost) account.smtpHost = "redbull.mxrouting.net";
  if (!account.smtpPort) account.smtpPort = 587;
  if (!account.imapHost) account.imapHost = account.smtpHost;
  if (!account.imapPort) account.imapPort = 993;
  if (!account.sentFolder) account.sentFolder = "Sent";
}

function addAccount(config, options) {
  const name = accountTarget(options, "account name");
  const email = options.accountOptions.email;
  const password = readPasswordInput(options, true);

  if (!email) {
    die("Missing email. Use --email address@example.com.");
  }

  if (config.accounts[name] && !options.force) {
    die(`Account "${name}" already exists. Use account update, or pass --force to replace it.`);
  }

  const account = {
    from: email,
    username: email,
    smtpHost: "redbull.mxrouting.net",
    smtpPort: 587,
    enableSsl: true,
    password: encryptPassword(password),
    imapHost: "redbull.mxrouting.net",
    imapPort: 993,
    sentFolder: "Sent",
  };
  applyAccountOptions(account, options.accountOptions);

  config.accounts[name] = account;
  if (options.makeDefault || !config.defaultAccount) {
    config.defaultAccount = name;
  }

  writeConfig(config);
  console.log(`Saved account ${name} (${account.from}).`);
}

function updateAccount(config, options) {
  const target = accountTarget(options);
  const { name, account } = findAccount(config, target);
  const password = readPasswordInput(options, false);

  applyAccountOptions(account, options.accountOptions);
  if (password) {
    account.password = encryptPassword(password);
  }

  if (options.makeDefault) {
    config.defaultAccount = name;
  }

  writeConfig(config);
  console.log(`Updated account ${name}.`);
}

function setPassword(config, options) {
  const target = accountTarget(options);
  const { name, account } = findAccount(config, target);
  const password = readPasswordInput(options, true);

  account.password = encryptPassword(password);
  writeConfig(config);
  console.log(`Updated password for ${name}.`);
}

function removeAccount(config, options) {
  const target = accountTarget(options);
  const { name } = findAccount(config, target);
  delete config.accounts[name];

  if (config.defaultAccount === name) {
    config.defaultAccount = Object.keys(config.accounts)[0] || "";
  }

  writeConfig(config);
  console.log(`Removed account ${name}.`);
}

function setDefaultAccount(config, options) {
  const target = accountTarget(options);
  const { name } = findAccount(config, target);
  config.defaultAccount = name;
  writeConfig(config);
  console.log(`Default account is now ${name}.`);
}

function showAccount(config, options) {
  const target = accountTarget(options);
  const { name, account } = findAccount(config, target);
  printAccount(name, account, name === config.defaultAccount);
}

function secureConfig(config) {
  let secured = 0;

  for (const [, account] of accountEntries(config)) {
    if (account.password && !passwordLooksEncrypted(account.password)) {
      account.password = encryptPassword(account.password);
      secured += 1;
    }
  }

  if (secured > 0) {
    writeConfig(config);
  }

  console.log(secured > 0 ? `Encrypted ${secured} password value(s).` : "All password values already look encrypted.");
}

function messageIdFor(sender) {
  const domain = String(sender || "").split("@")[1] || "localhost";
  const random = `${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;
  return `<${random}@${domain}>`;
}

function buildMailOptions(accountName, account, options) {
  const sender = options.sender || account.from || account.username;
  const mailOptions = {
    from: sender,
    to: options.to,
    cc: options.cc.length ? options.cc : undefined,
    bcc: options.bcc.length ? options.bcc : undefined,
    subject: options.subject,
    messageId: messageIdFor(sender),
    attachments: options.attachments.map((attachmentPath) => ({ path: path.resolve(attachmentPath) })),
  };

  if (options.html) {
    mailOptions.html = options.body;
  } else {
    mailOptions.text = options.body;
  }

  return { accountName, sender, mailOptions };
}

async function buildRawMessage(mailOptions) {
  const streamTransport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: "windows",
  });
  const info = await streamTransport.sendMail(mailOptions);
  return info.message;
}

async function appendToSent(account, password, folder, rawMessage) {
  const host = account.imapHost || account.smtpHost;
  const port = Number(account.imapPort || 993);
  const client = new ImapFlow({
    host,
    port,
    secure: account.imapSecure ?? true,
    auth: {
      user: account.username,
      pass: password,
    },
    logger: false,
  });

  try {
    await client.connect();
    await client.append(folder || "Sent", rawMessage, ["\\Seen"], new Date());
    await client.logout();
  } catch (error) {
    client.close();
    throw error;
  }
}

function createSmtpTransport(account, password) {
  return nodemailer.createTransport({
    host: account.smtpHost,
    port: Number(account.smtpPort || 587),
    secure: account.smtpSecure ?? Number(account.smtpPort) === 465,
    auth: {
      user: account.username,
      pass: password,
    },
  });
}

async function verifyImap(account, password) {
  if (!account.imapHost) {
    return "not configured";
  }

  const client = new ImapFlow({
    host: account.imapHost,
    port: Number(account.imapPort || 993),
    secure: account.imapSecure ?? true,
    auth: {
      user: account.username,
      pass: password,
    },
    logger: false,
  });

  try {
    await client.connect();
    await client.logout();
    return "ok";
  } catch (error) {
    client.close();
    throw error;
  }
}

async function verifyAccounts(config, options) {
  const targets = options.all
    ? accountEntries(config).map(([name, account]) => ({ name, account }))
    : [findAccount(config, options.account)];

  let failures = 0;
  for (const { name, account } of targets) {
    try {
      const password = decryptPassword(account.password);
      const smtp = createSmtpTransport(account, password);
      await smtp.verify();
      const imap = await verifyImap(account, password);
      console.log(`${name}\tSMTP ok\tIMAP ${imap}`);
    } catch (error) {
      failures += 1;
      console.error(`${name}\tFAILED\t${error.message}`);
    }
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

async function sendMail(config, options) {
  const { name: accountName, account } = findAccount(config, options.account);
  const password = decryptPassword(account.password);
  const { sender, mailOptions } = buildMailOptions(accountName, account, options);

  if (options.dryRun) {
    console.log("Dry run only. No email sent.");
    console.log(`Account: ${accountName}`);
    console.log(`From: ${sender}`);
    console.log(`To: ${options.to.join(", ")}`);
    if (options.cc.length) console.log(`Cc: ${options.cc.join(", ")}`);
    if (options.bcc.length) console.log(`Bcc: ${options.bcc.join(", ")}`);
    console.log(`Subject: ${options.subject}`);
    console.log(`Body: ${options.body.length} characters, ${options.body.split(/\r?\n/).length} line(s)`);
    if (options.attachments.length) console.log(`Attachments: ${options.attachments.join(", ")}`);
    return;
  }

  const transporter = createSmtpTransport(account, password);

  const info = await transporter.sendMail(mailOptions);

  if (options.saveSent) {
    try {
      const rawMessage = await buildRawMessage(mailOptions);
      await appendToSent(account, password, account.sentFolder || "Sent", rawMessage);
    } catch (error) {
      console.warn(`Sent email, but could not save a Sent copy: ${error.message}`);
    }
  }

  console.log(`Sent to ${options.to.join(", ")}`);
  if (info.messageId) {
    console.log(`Message ID: ${info.messageId}`);
  }
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));

  if (command === "help") {
    console.log(usage());
    return;
  }

  const config = readConfig({ create: command === "account:add" });

  if (command === "accounts") {
    listAccounts(config);
    return;
  }

  if (command === "account:show") {
    showAccount(config, options);
    return;
  }

  if (command === "account:add") {
    addAccount(config, options);
    return;
  }

  if (command === "account:update") {
    updateAccount(config, options);
    return;
  }

  if (command === "account:set-password") {
    setPassword(config, options);
    return;
  }

  if (command === "account:remove") {
    removeAccount(config, options);
    return;
  }

  if (command === "account:default") {
    setDefaultAccount(config, options);
    return;
  }

  if (command === "secure-config") {
    secureConfig(config);
    return;
  }

  if (command === "verify") {
    await verifyAccounts(config, options);
    return;
  }

  await sendMail(config, resolveMessage(options));
}

main().catch((error) => {
  die(error.stack || error.message || String(error));
});
