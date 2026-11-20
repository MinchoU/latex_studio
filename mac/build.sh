#!/bin/zsh
# Build the native macOS shell (a WKWebView window that starts the local server if needed)
# and install it to ~/Applications/LaTeX Studio.app. Requires Xcode Command Line Tools (clang).
set -e; cd "${0:A:h}"
clang -fobjc-arc -O2 -framework Cocoa -framework WebKit main.m -o LaTeXStudio
APP="${APP_DIR:-$HOME/Applications}/LaTeX Studio.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp Info.plist "$APP/Contents/Info.plist"
cp LaTeXStudio "$APP/Contents/MacOS/LaTeXStudio"
cp AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"
codesign --force --deep -s - "$APP"
echo "installed → $APP"
echo "The app starts the server from ~/latex-studio by default; set LATEX_STUDIO_DIR to use another checkout."
