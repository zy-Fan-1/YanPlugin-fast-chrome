Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)

exeRelease = fso.BuildPath(rootDir, "capsule\target\release\fast-chrome-capsule.exe")
exeDist = fso.BuildPath(rootDir, "dist\fast-chrome-capsule-win-x64.exe")
exeRoot = fso.BuildPath(rootDir, "fast-chrome-capsule.exe")
daemonJs = fso.BuildPath(scriptDir, "bridge-server.mjs")

WshShell.CurrentDirectory = rootDir

If fso.FileExists(exeRelease) Then
  WshShell.Run """" & exeRelease & """", 0, False
ElseIf fso.FileExists(exeRoot) Then
  WshShell.Run """" & exeRoot & """", 0, False
ElseIf fso.FileExists(exeDist) Then
  WshShell.Run """" & exeDist & """", 0, False
Else
  WshShell.Run "node """ & daemonJs & """", 0, False
End If
