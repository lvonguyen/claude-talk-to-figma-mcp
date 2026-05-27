#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

// Get current file directory (ES modules don't have __dirname)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Determine the location of Claude Desktop configuration file
const configPath = os.platform() === 'darwin' 
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  : path.join(os.homedir(), 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json');

// Get the absolute path of package.json
const packageJsonPath = path.join(__dirname, '..', 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
const packageName = packageJson.name;
const packageVersion = packageJson.version;

console.log(`Configuring Claude Desktop for ${packageName} v${packageVersion}...`);

// Create backups
function backupFile(filePath) {
  if (fs.existsSync(filePath)) {
    const backupPath = `${filePath}.backup-${Date.now()}`;
    fs.copyFileSync(filePath, backupPath);
    console.log(`Backup created at: ${backupPath}`);
  }
}

// Read existing configuration or create new one
let config = {};
try {
  if (fs.existsSync(configPath)) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    console.log('Existing configuration found.');
    backupFile(configPath);
  } else {
    console.log('No existing configuration found. Creating new one.');
    
    // Create required directories if they don't exist
    const configDir = path.dirname(configPath);
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true });
      console.log(`Directory created: ${configDir}`);
    }
  }
} catch (e) {
  console.error(`Error reading existing configuration: ${e.message}`);
  console.error('Creating new configuration.');
}

const httpPort = Number(process.env.FIGMA_MCP_HTTP_PORT || 3846);
const endpointUrl = `http://127.0.0.1:${httpPort}/mcp`;

// Add MCP configuration
config.mcpServers = config.mcpServers || {};
config.mcpServers['ClaudeTalkToFigma'] = {
  type: 'http',
  url: endpointUrl
};

console.log('Updated configuration for ClaudeTalkToFigma:');
console.log(JSON.stringify(config.mcpServers['ClaudeTalkToFigma'], null, 2));

// Write configuration
try {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  console.log(`Configuration saved to ${configPath}`);
  console.log('\nConfiguration completed successfully.');
  console.log('\nTo use this MCP in Claude Desktop:');
  console.log('1. Restart Claude Desktop if it\'s running');
  console.log('2. Open Claude Desktop and select "ClaudeTalkToFigma" from the MCPs list');
  console.log('3. Start the native stack: bun run native:bootstrap');
  console.log(`4. Confirm the MCP endpoint is healthy at ${endpointUrl}`);
  console.log('5. Install and run the Figma plugin');
} catch (e) {
  console.error(`Error writing configuration: ${e.message}`);
  console.error(`Make sure you have write permissions for: ${configPath}`);
}
