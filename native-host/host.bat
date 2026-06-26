@echo off
rem Native messaging launcher. Chrome passes the extension origin + a handle as
rem arguments; forward them to host.js. node must be on PATH.
node "%~dp0host.js" %*
