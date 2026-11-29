#!/usr/bin/env bash
# Starts the Manga Notes backend in this terminal (Linux and macOS; start_backend.bat on Windows). Ctrl+C stops it.
exec bash "$(dirname "$0")/mn.sh" serve
