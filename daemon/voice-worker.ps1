param(
  [string]$Lang = "zh-CN",
  [double]$MinConfidence = 0.25
)

$ErrorActionPreference = "Stop"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom
[Console]::InputEncoding = $utf8NoBom

function Emit-Json($obj) {
  $line = $obj | ConvertTo-Json -Compress -Depth 4
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

try {
  Add-Type -AssemblyName System.Speech
} catch {
  Emit-Json @{ type = "error"; message = "无法加载 System.Speech 组件: $($_.Exception.Message)" }
  exit 1
}

$recognizers = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())
if ($recognizers.Count -eq 0) {
  Emit-Json @{ type = "error"; message = "系统未安装离线语音识别引擎" }
  exit 1
}

$selected = $recognizers | Where-Object { $_.Culture.Name -ieq $Lang } | Select-Object -First 1
if (-not $selected) {
  $prefix = ($Lang -split '-')[0]
  $selected = $recognizers | Where-Object { $_.Culture.Name -like "$prefix*" } | Select-Object -First 1
}
if (-not $selected) {
  $selected = $recognizers | Select-Object -First 1
}

$engine = $null
try {
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($selected.Culture)
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $engine.InitialSilenceTimeout = [TimeSpan]::Zero
  $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(750)
  $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(950)
  $engine.BabbleTimeout = [TimeSpan]::FromSeconds(8)
  $engine.SetInputToDefaultAudioDevice()
} catch {
  Emit-Json @{ type = "error"; message = "麦克风或语音引擎初始化失败: $($_.Exception.Message)" }
  if ($engine) { try { $engine.Dispose() } catch {} }
  exit 1
}

$queue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$shared = @{
  queue = $queue
  minConf = [double]$MinConfidence
  lastLevelTick = [Environment]::TickCount
  lastLevel = -1
}

Register-ObjectEvent -InputObject $engine -EventName SpeechHypothesized -MessageData $shared -Action {
  try {
    $txt = [string]$EventArgs.Result.Text
    if ($txt -and $txt.Trim().Length -gt 0) {
      $payload = (@{ type = "interim"; text = $txt.Trim() } | ConvertTo-Json -Compress)
      $Event.MessageData.queue.Enqueue($payload)
    }
  } catch {}
} | Out-Null

Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -MessageData $shared -Action {
  try {
    $res = $EventArgs.Result
    $txt = [string]$res.Text
    $conf = [double]$res.Confidence
    if ($txt -and $txt.Trim().Length -gt 0 -and $conf -ge $Event.MessageData.minConf) {
      $payload = (@{
        type = "final"
        text = $txt.Trim()
        confidence = [Math]::Round($conf, 3)
      } | ConvertTo-Json -Compress)
      $Event.MessageData.queue.Enqueue($payload)
    }
  } catch {}
} | Out-Null

Register-ObjectEvent -InputObject $engine -EventName SpeechRecognitionRejected -MessageData $shared -Action {
  try {
    $res = $EventArgs.Result
    $txt = if ($res) { [string]$res.Text } else { "" }
    $conf = if ($res) { [double]$res.Confidence } else { 0 }
    if ($txt -and $txt.Trim().Length -gt 0 -and $conf -ge 0.15) {
      $payload = (@{ type = "interim"; text = $txt.Trim() } | ConvertTo-Json -Compress)
      $Event.MessageData.queue.Enqueue($payload)
    }
  } catch {}
} | Out-Null

Register-ObjectEvent -InputObject $engine -EventName AudioLevelUpdated -MessageData $shared -Action {
  try {
    $now = [Environment]::TickCount
    $lvl = [int]$EventArgs.AudioLevel
    $prev = [int]$Event.MessageData.lastLevel
    if (($now - [int]$Event.MessageData.lastLevelTick) -ge 120 -or ($lvl -ge 8 -and $prev -lt 8)) {
      $Event.MessageData.lastLevelTick = $now
      $Event.MessageData.lastLevel = $lvl
      $payload = (@{ type = "level"; level = $lvl } | ConvertTo-Json -Compress)
      $Event.MessageData.queue.Enqueue($payload)
    }
  } catch {}
} | Out-Null

try {
  $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
  Emit-Json @{
    type = "ready"
    lang = $selected.Culture.Name
    engine = $selected.Name
  }

  while ($true) {
    $msg = $null
    while ($queue.TryDequeue([ref]$msg)) {
      [Console]::Out.WriteLine($msg)
      [Console]::Out.Flush()
    }
    Start-Sleep -Milliseconds 50
  }
} catch {
  Emit-Json @{ type = "error"; message = "语音监听异常: $($_.Exception.Message)" }
} finally {
  try { $engine.RecognizeAsyncCancel() } catch {}
  try { $engine.Dispose() } catch {}
}
