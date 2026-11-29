@echo off
rem Starts the Manga Notes backend in this window. Close the window (or Ctrl+C) to stop it.
title Manga Notes backend
call "%~dp0mn.bat" serve
pause
