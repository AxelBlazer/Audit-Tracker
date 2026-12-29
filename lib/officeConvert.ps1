# lib/officeConvert.ps1
# Converts one Office document to PDF with the locally installed Microsoft
# Office (COM automation). Spawned by lib/officeConvert.js with absolute paths.
# Macros are force-disabled, files are opened read-only and no link updates or
# alerts are allowed, so an uploaded document cannot run anything or pop up
# dialogs on the server.
param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$OutputPath,
  [Parameter(Mandatory = $true)][string]$Extension
)

$ErrorActionPreference = 'Stop'
$ext = $Extension.ToLowerInvariant()
$inputFull = [System.IO.Path]::GetFullPath($InputPath)
$outputFull = [System.IO.Path]::GetFullPath($OutputPath)

function Convert-Word {
  $app = New-Object -ComObject Word.Application
  try {
    $app.Visible = $false
    $app.DisplayAlerts = 0          # wdAlertsNone
    $app.AutomationSecurity = 3    # msoAutomationSecurityForceDisable - no macros
    try { $app.Options.UpdateLinksAtOpen = $false } catch { }
    $doc = $app.Documents.Open($inputFull, $false, $true, $false)  # no convert prompt, read-only, not in recent files
    try {
      $doc.SaveAs([ref]$outputFull, [ref]17)                      # wdFormatPDF
    } finally {
      $doc.Close(0)                                              # wdDoNotSaveChanges
    }
  } finally {
    $app.Quit()
  }
}

function Convert-Excel {
  $app = New-Object -ComObject Excel.Application
  try {
    $app.Visible = $false
    $app.DisplayAlerts = $false
    $app.AutomationSecurity = 3
    $wb = $app.Workbooks.Open($inputFull, 0, $true)               # no link updates, read-only
    try {
      $wb.ExportAsFixedFormat(0, $outputFull)                     # xlTypePDF
    } finally {
      $wb.Close($false)
    }
  } finally {
    $app.Quit()
  }
}

function Convert-PowerPoint {
  $app = New-Object -ComObject PowerPoint.Application
  try {
    $pres = $app.Presentations.Open($inputFull, $true, $false, $false)  # read-only, no window
    try {
      $pres.SaveAs($outputFull, 32)                               # ppSaveAsPDF
    } finally {
      $pres.Close()
    }
  } finally {
    $app.Quit()
  }
}

switch ($ext) {
  { $_ -in '.doc', '.docx' } { Convert-Word }
  { $_ -in '.xls', '.xlsx' } { Convert-Excel }
  { $_ -in '.ppt', '.pptx' } { Convert-PowerPoint }
  default { throw "Unsupported Office extension: $ext" }
}

if (-not (Test-Path -LiteralPath $outputFull)) { throw 'Conversion produced no PDF output.' }
