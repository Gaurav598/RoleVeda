' RoleVeda — Silent 1-Click Windows Launcher
' Starts RoleVeda strictly on http://127.0.0.1:3847 with NO visible terminal window.
' Automatically opens the authenticated dashboard in your default browser.
Option Explicit

Dim fso, shell, root
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

root = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = root

' Launch native Node server hidden (windowStyle = 0) so Ollama RTX 4060 & Chrome PDF work directly.
shell.Run "node scripts/dashboard-server.mjs", 0, False
