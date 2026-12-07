Option Explicit
Dim shell, files, powershell
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
shell.CurrentDirectory = files.GetParentFolderName(WScript.ScriptFullName)
If Not files.FileExists("RUN_WINDOWS.ps1") Then
    MsgBox "Missing RUN_WINDOWS.ps1. Extract the complete OCC portable ZIP.", vbCritical, "OCC Futures"
    WScript.Quit 1
End If
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
shell.Run """" & powershell & """ -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "".\RUN_WINDOWS.ps1""", 0, False
