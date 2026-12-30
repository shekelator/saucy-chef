/**
 * Metro config: watch frontend/ so app code can import the SPA's
 * platform-neutral layer (../frontend/src/{api,auth,types,markdown}.ts)
 * directly — a single source of truth shared with the web build.
 *
 * nodeModulesPaths stays app-local on purpose: bare specifiers must resolve
 * in THIS app's node_modules (the web SPA's react 19 / react-dom would be
 * wrong for RN), even though the source files it imports live a directory
 * up.
 */

import { getDefaultConfig } from 'expo/metro-config';
import path from 'node:path';

const projectRoot = __dirname;
const frontendRoot = path.resolve(projectRoot, '..', 'frontend');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [frontendRoot];

// Default resolver is app-local (expo resolves node_modules relative to the
// project root); keep it explicit here to document that shared code must NOT
// fall through to the SPA's dependency tree.
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, 'node_modules')];

export default config;
