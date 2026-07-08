param(
  [Alias("a")]
  [string]$Account = "default",

  [switch]$ListAccounts,

  [switch]$DryRun,

  [switch]$NoSaveSent,

  [Parameter(Position = 0)]
  [string[]]$To,

  [Parameter(Position = 1)]
  [string]$Subject,

  [Parameter(Position = 2)]
  [string]$Body,

  [string]$From,

  [switch]$Html
)

$ErrorActionPreference = "Stop"

if ($env:RBMAIL_CONFIG) {
  $configPath = $env:RBMAIL_CONFIG
} else {
  $localConfig = Join-Path $PSScriptRoot "config.json"
  $localExample = Join-Path $PSScriptRoot "config.example.json"
  if (Test-Path -LiteralPath $localConfig -PathType Leaf -ErrorAction SilentlyContinue -or
      Test-Path -LiteralPath $localExample -PathType Leaf -ErrorAction SilentlyContinue) {
    $configPath = $localConfig
  } else {
    $configPath = Join-Path $env:USERPROFILE ".restorebase-mail\config.json"
  }
}

if (!(Test-Path -LiteralPath $configPath)) {
  throw "Mail config not found at $configPath. Run the setup command first."
}

$rootConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json

if ($rootConfig.accounts) {
  if ($ListAccounts) {
    $rootConfig.accounts.PSObject.Properties | ForEach-Object {
      $accountConfig = $_.Value
      $defaultMarker = if ($_.Name -eq $rootConfig.defaultAccount) { " *" } else { "" }
      Write-Host "$($_.Name)$defaultMarker`t$($accountConfig.from)"
    }
    return
  }

  if ($Account -eq "default") {
    $Account = $rootConfig.defaultAccount
  }

  $config = $rootConfig.accounts.$Account
  if (!$config) {
    $match = $rootConfig.accounts.PSObject.Properties | Where-Object {
      $_.Value.username -eq $Account -or $_.Value.from -eq $Account
    } | Select-Object -First 1
    if ($match) {
      $Account = $match.Name
      $config = $match.Value
    }
  }

  if (!$config) {
    $available = ($rootConfig.accounts.PSObject.Properties.Name -join ", ")
    throw "Unknown mail account '$Account'. Available accounts: $available"
  }
} else {
  if ($ListAccounts) {
    Write-Host "default`t$($rootConfig.from)"
    return
  }
  $config = $rootConfig
}

if (!$Body -and [Console]::IsInputRedirected) {
  $Body = [Console]::In.ReadToEnd()
}

if (!$To -or $To.Count -eq 0) {
  throw "Email recipient is empty. Pass one or more recipients, or use -ListAccounts."
}

if (!$Subject) {
  throw "Email subject is empty. Pass a subject, or use -ListAccounts."
}

if (!$Body) {
  throw "Email body is empty. Pass a body argument or pipe text into rbmail."
}

function ConvertTo-MailHeaderEncodedWord {
  param([string]$Value)

  if ($Value -match "^[\x00-\x7F]*$") {
    return $Value
  }

  $bytes = [System.Text.Encoding]::UTF8.GetBytes($Value)
  return "=?UTF-8?B?$([Convert]::ToBase64String($bytes))?="
}

function Escape-ImapQuotedString {
  param([string]$Value)
  return ($Value -replace "\\", "\\") -replace '"', '\"'
}

function New-Rfc822Message {
  param(
    [string]$Sender,
    [string[]]$Recipients,
    [string]$MessageSubject,
    [string]$MessageBody,
    [bool]$IsHtml
  )

  $contentType = if ($IsHtml) { "text/html" } else { "text/plain" }
  $messageIdDomain = ($Sender -split "@", 2)[1]
  if (!$messageIdDomain) {
    $messageIdDomain = "localhost"
  }

  $headers = @(
    "From: $Sender",
    "To: $($Recipients -join ', ')",
    "Subject: $(ConvertTo-MailHeaderEncodedWord $MessageSubject)",
    "Date: $([DateTimeOffset]::Now.ToString('r'))",
    "Message-ID: <$([Guid]::NewGuid().ToString('N'))@$messageIdDomain>",
    "MIME-Version: 1.0",
    "Content-Type: $contentType; charset=utf-8",
    "Content-Transfer-Encoding: 8bit"
  )

  return (($headers -join "`r`n") + "`r`n`r`n" + ($MessageBody -replace "`r?`n", "`r`n") + "`r`n")
}

function Read-ImapLine {
  param([System.IO.StreamReader]$Reader)

  $line = $Reader.ReadLine()
  if ($null -eq $line) {
    throw "IMAP connection closed unexpectedly."
  }
  return $line
}

function Read-ImapTaggedResponse {
  param(
    [System.IO.StreamReader]$Reader,
    [string]$Tag
  )

  $lines = New-Object System.Collections.Generic.List[string]
  while ($true) {
    $line = Read-ImapLine $Reader
    $lines.Add($line)
    if ($line.StartsWith("$Tag ")) {
      if ($line -notmatch "^$([Regex]::Escape($Tag)) OK\b") {
        throw "IMAP command failed: $($lines -join ' | ')"
      }
      return $lines
    }
  }
}

function Write-AsciiToStream {
  param(
    [System.IO.Stream]$Stream,
    [string]$Text
  )

  $bytes = [System.Text.Encoding]::ASCII.GetBytes($Text)
  $Stream.Write($bytes, 0, $bytes.Length)
  $Stream.Flush()
}

function Save-MessageToSentFolder {
  param(
    [pscustomobject]$MailConfig,
    [string]$PlainPassword,
    [string]$RawMessage
  )

  $imapHost = if ($MailConfig.imapHost) { $MailConfig.imapHost } else { $MailConfig.smtpHost }
  $imapPort = if ($MailConfig.imapPort) { [int]$MailConfig.imapPort } else { 993 }
  $sentFolder = if ($MailConfig.sentFolder) { $MailConfig.sentFolder } else { "Sent" }

  $client = [System.Net.Sockets.TcpClient]::new($imapHost, $imapPort)
  $ssl = $null
  $reader = $null

  try {
    $ssl = [System.Net.Security.SslStream]::new($client.GetStream(), $false)
    $ssl.AuthenticateAsClient($imapHost)
    $reader = [System.IO.StreamReader]::new($ssl, [System.Text.Encoding]::ASCII)

    [void](Read-ImapLine $reader)

    $tagId = 1

    $loginTag = "A$($tagId.ToString('000'))"
    $tagId += 1
    $escapedUser = Escape-ImapQuotedString $MailConfig.username
    $escapedPassword = Escape-ImapQuotedString $PlainPassword
    Write-AsciiToStream $ssl "$loginTag LOGIN `"$escapedUser`" `"$escapedPassword`"`r`n"
    [void](Read-ImapTaggedResponse $reader $loginTag)

    $messageBytes = [System.Text.Encoding]::UTF8.GetBytes($RawMessage)
    $folder = Escape-ImapQuotedString $sentFolder
    $offset = [DateTimeOffset]::Now.ToString("zzz") -replace ":(\d\d)$", '$1'
    $internalDate = [DateTimeOffset]::Now.ToString("dd-MMM-yyyy HH:mm:ss") + " " + $offset

    $appendTag = "A$($tagId.ToString('000'))"
    $tagId += 1
    Write-AsciiToStream $ssl "$appendTag APPEND `"$folder`" (\Seen) `"$internalDate`" {$($messageBytes.Length)}`r`n"

    $continuation = Read-ImapLine $reader
    if (!$continuation.StartsWith("+")) {
      throw "IMAP APPEND was not accepted: $continuation"
    }

    $ssl.Write($messageBytes, 0, $messageBytes.Length)
    Write-AsciiToStream $ssl "`r`n"
    [void](Read-ImapTaggedResponse $reader $appendTag)

    $logoutTag = "A$($tagId.ToString('000'))"
    Write-AsciiToStream $ssl "$logoutTag LOGOUT`r`n"
  } finally {
    if ($reader) { $reader.Dispose() }
    if ($ssl) { $ssl.Dispose() }
    $client.Dispose()
  }
}

$securePassword = ConvertTo-SecureString $config.password
$credential = [System.Net.NetworkCredential]::new($config.username, $securePassword)
$plainPassword = $credential.Password

$sender = if ($From) { $From } else { $config.from }
$rawMessage = New-Rfc822Message $sender $To $Subject $Body ([bool]$Html)

if ($DryRun) {
  Write-Host "Dry run only. No email sent."
  Write-Host "Account: $Account"
  Write-Host "From: $sender"
  Write-Host "To: $($To -join ', ')"
  Write-Host "Subject: $Subject"
  return
}

$message = [System.Net.Mail.MailMessage]::new()
$message.From = [System.Net.Mail.MailAddress]::new($sender)

foreach ($recipient in $To) {
  $message.To.Add($recipient)
}

$message.Subject = $Subject
$message.Body = $Body
$message.IsBodyHtml = [bool]$Html

$client = [System.Net.Mail.SmtpClient]::new($config.smtpHost, [int]$config.smtpPort)
$client.EnableSsl = [bool]$config.enableSsl
$client.Credentials = [System.Net.NetworkCredential]::new($config.username, $plainPassword)

try {
  $client.Send($message)
  if (!$NoSaveSent) {
    Save-MessageToSentFolder $config $plainPassword $rawMessage
  }
  Write-Host "Sent to $($To -join ', ')"
} finally {
  $message.Dispose()
  $client.Dispose()
}
