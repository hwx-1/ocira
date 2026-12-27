#!/usr/bin/env node
import { setDesktopVersion } from "./desktop-version.mjs";

// CI reads the new version from stdout.
console.log(setDesktopVersion(process.cwd()));
