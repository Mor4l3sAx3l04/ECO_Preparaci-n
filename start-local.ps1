$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

$NodePath = "C:\Program Files\nodejs\node.exe"
if (Test-Path $NodePath) {
  & $NodePath server.js
} else {
  node server.js
}
