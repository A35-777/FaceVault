# Launch FaceVault from source.
# Examples:
#   .\run.ps1                         # native desktop window
#   .\run.ps1 --browser               # app-mode browser window
#   .\run.ps1 --server --port 8765    # web / PWA server only
param([Parameter(ValueFromRemainingArguments = $true)] $Args)
Set-Location $PSScriptRoot
python app.py @Args
