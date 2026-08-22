#!/usr/bin/env node
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const os = require('os');
const fs = require('fs').promises;
const path = require('path');

const execAsync = promisify(exec);

// Phase 4: best-effort ledger logging (enforcement-via-detection).
// ledger_log.mjs is ESM and this file is CommonJS, so it loads via async import().
// Optional — if the helper is missing or broken the server still runs, logging off.
let noteCall = () => {};
try {
  const { pathToFileURL } = require('url');
  const _ledgerUrl = pathToFileURL(path.resolve(__dirname, '../../harness/ledger_log.mjs')).href;
  import(_ledgerUrl)
    .then((m) => { noteCall = m.noteCall; })
    .catch((e) => { console.error('[mcp-system] ledger logging disabled:', e.message); });
} catch (e) {
  console.error('[mcp-system] ledger logging disabled:', e.message);
}

const server = new Server(
  {
    name: 'mcp-system',
    version: '0.1.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Helper to safely execute system commands
async function executeCommand(command, options = {}) {
  try {
    const { stdout, stderr } = await execAsync(command, {
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer
      ...options
    });
    
    return {
      success: true,
      stdout: stdout.trim(),
      stderr: stderr.trim()
    };
  } catch (error) {
    return {
      success: false,
      stdout: error.stdout?.trim() || '',
      stderr: error.stderr?.trim() || error.message,
      exitCode: error.code
    };
  }
}

// Tool handlers
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'system_exec',
        description: 'Execute a system command',
        inputSchema: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'Command to execute',
            },
            cwd: {
              type: 'string',
              description: 'Working directory (optional)',
            },
            env: {
              type: 'object',
              description: 'Environment variables (optional)',
            },
          },
          required: ['command'],
        },
      },
      {
        name: 'system_info',
        description: 'Get system information',
        inputSchema: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: ['all', 'cpu', 'memory', 'disk', 'network', 'os'],
              description: 'Type of information to retrieve',
              default: 'all',
            },
          },
        },
      },
      {
        name: 'process_list',
        description: 'List running processes',
        inputSchema: {
          type: 'object',
          properties: {
            filter: {
              type: 'string',
              description: 'Filter processes by name',
            },
            limit: {
              type: 'number',
              description: 'Maximum number of processes to return',
              default: 50,
            },
          },
        },
      },
      {
        name: 'process_kill',
        description: 'Kill a process by PID',
        inputSchema: {
          type: 'object',
          properties: {
            pid: {
              type: 'number',
              description: 'Process ID to kill',
            },
            signal: {
              type: 'string',
              description: 'Signal to send (default: SIGTERM)',
              default: 'SIGTERM',
            },
          },
          required: ['pid'],
        },
      },
      {
        name: 'env_get',
        description: 'Get environment variables',
        inputSchema: {
          type: 'object',
          properties: {
            variable: {
              type: 'string',
              description: 'Specific variable to get (optional, returns all if not specified)',
            },
          },
        },
      },
      {
        name: 'env_set',
        description: 'Set an environment variable for the current process',
        inputSchema: {
          type: 'object',
          properties: {
            variable: {
              type: 'string',
              description: 'Variable name',
            },
            value: {
              type: 'string',
              description: 'Variable value',
            },
          },
          required: ['variable', 'value'],
        },
      },
      {
        name: 'service_status',
        description: 'Check status of a system service (macOS/Linux)',
        inputSchema: {
          type: 'object',
          properties: {
            service: {
              type: 'string',
              description: 'Service name',
            },
          },
          required: ['service'],
        },
      },
      {
        name: 'port_check',
        description: 'Check if a port is in use',
        inputSchema: {
          type: 'object',
          properties: {
            port: {
              type: 'number',
              description: 'Port number to check',
            },
            host: {
              type: 'string',
              description: 'Host to check (default: localhost)',
              default: 'localhost',
            },
          },
          required: ['port'],
        },
      },
      {
        name: 'disk_usage',
        description: 'Get disk usage information',
        inputSchema: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Path to check (default: /)',
              default: '/',
            },
          },
        },
      },
      {
        name: 'network_info',
        description: 'Get network interface information',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'system_help',
        description: 'Get comprehensive documentation for all system functions',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      }
    ],
  };
});

async function dispatchTool(request) {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case 'system_exec': {
        const result = await executeCommand(args.command, {
          cwd: args.cwd,
          env: { ...process.env, ...args.env }
        });
        
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case 'system_info': {
        const info = {};
        
        if (args.type === 'all' || args.type === 'os') {
          info.os = {
            platform: os.platform(),
            type: os.type(),
            release: os.release(),
            arch: os.arch(),
            hostname: os.hostname(),
            homedir: os.homedir(),
            tmpdir: os.tmpdir(),
            uptime: os.uptime(),
          };
        }
        
        if (args.type === 'all' || args.type === 'cpu') {
          info.cpu = {
            model: os.cpus()[0]?.model,
            cores: os.cpus().length,
            speed: os.cpus()[0]?.speed,
            loadavg: os.loadavg(),
          };
        }
        
        if (args.type === 'all' || args.type === 'memory') {
          info.memory = {
            total: os.totalmem(),
            free: os.freemem(),
            used: os.totalmem() - os.freemem(),
            percentage: ((os.totalmem() - os.freemem()) / os.totalmem() * 100).toFixed(2) + '%',
          };
        }
        
        if (args.type === 'all' || args.type === 'network') {
          info.network = os.networkInterfaces();
        }
        
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(info, null, 2),
          }],
        };
      }

      case 'process_list': {
        const platform = os.platform();
        let command;
        
        if (platform === 'darwin' || platform === 'linux') {
          command = 'ps aux';
        } else if (platform === 'win32') {
          command = 'tasklist';
        } else {
          throw new Error(`Unsupported platform: ${platform}`);
        }
        
        const result = await executeCommand(command);
        
        if (!result.success) {
          throw new Error(`Failed to list processes: ${result.stderr}`);
        }
        
        let processes = result.stdout.split('\n').slice(1); // Remove header
        
        if (args.filter) {
          processes = processes.filter(line => 
            line.toLowerCase().includes(args.filter.toLowerCase())
          );
        }
        
        if (args.limit) {
          processes = processes.slice(0, args.limit);
        }
        
        return {
          content: [{
            type: 'text',
            text: processes.join('\n'),
          }],
        };
      }

      case 'process_kill': {
        const command = process.platform === 'win32' 
          ? `taskkill /PID ${args.pid} /F`
          : `kill -${args.signal || 'TERM'} ${args.pid}`;
        
        const result = await executeCommand(command);
        
        return {
          content: [{
            type: 'text',
            text: result.success 
              ? `Process ${args.pid} killed successfully`
              : `Failed to kill process: ${result.stderr}`,
          }],
        };
      }

      case 'env_get': {
        const env = args.variable 
          ? { [args.variable]: process.env[args.variable] }
          : process.env;
        
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(env, null, 2),
          }],
        };
      }

      case 'env_set': {
        process.env[args.variable] = args.value;
        
        return {
          content: [{
            type: 'text',
            text: `Set ${args.variable}=${args.value}`,
          }],
        };
      }

      case 'service_status': {
        const platform = os.platform();
        let command;
        
        if (platform === 'darwin') {
          command = `launchctl list | grep ${args.service}`;
        } else if (platform === 'linux') {
          command = `systemctl status ${args.service}`;
        } else {
          throw new Error(`Service management not supported on ${platform}`);
        }
        
        const result = await executeCommand(command);
        
        return {
          content: [{
            type: 'text',
            text: result.stdout || result.stderr,
          }],
        };
      }

      case 'port_check': {
        const command = `lsof -i :${args.port} || netstat -an | grep ${args.port}`;
        const result = await executeCommand(command);
        
        const inUse = result.success && result.stdout.length > 0;
        
        return {
          content: [{
            type: 'text',
            text: inUse 
              ? `Port ${args.port} is in use:\n${result.stdout}`
              : `Port ${args.port} is available`,
          }],
        };
      }

      case 'disk_usage': {
        const command = process.platform === 'win32'
          ? `wmic logicaldisk get size,freespace,caption`
          : `df -h ${args.path}`;
        
        const result = await executeCommand(command);
        
        if (!result.success) {
          throw new Error(`Failed to get disk usage: ${result.stderr}`);
        }
        
        return {
          content: [{
            type: 'text',
            text: result.stdout,
          }],
        };
      }

      case 'network_info': {
        const interfaces = os.networkInterfaces();
        const info = {};
        
        for (const [name, addrs] of Object.entries(interfaces)) {
          info[name] = addrs.map(addr => ({
            address: addr.address,
            family: addr.family,
            internal: addr.internal,
            mac: addr.mac,
          }));
        }
        
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(info, null, 2),
          }],
        };
      }

      case 'system_help': {
        const helpText = `
# ⚙️ System MCP Server - System Automation and Control

## Purpose
System automation and control for Claude - execute commands, manage processes, get system information, and more.

## Available Tools

### Command Execution

#### system_exec
Execute a system command:
- **command**: Command to execute
- **cwd**: Working directory (optional)
- **env**: Environment variables (optional)
- Returns stdout, stderr, and exit code

### System Information

#### system_info
Get system information:
- **type**: Type of information (all | cpu | memory | disk | network | os, default: all)
- Returns comprehensive system details

#### network_info
Get network interface information:
- No parameters required
- Returns all network interfaces with addresses

#### disk_usage
Get disk usage information:
- **path**: Path to check (default: /)
- Returns disk space usage for specified path

### Process Management

#### process_list
List running processes:
- **filter**: Filter processes by name (optional)
- **limit**: Maximum processes to return (default: 50)
- Returns process information including PID, name, CPU, memory

#### process_kill
Kill a process by PID:
- **pid**: Process ID to kill
- **signal**: Signal to send (default: SIGTERM)
- Terminates the specified process

### Environment Management

#### env_get
Get environment variables:
- **variable**: Specific variable to get (optional, returns all if not specified)
- Returns environment variable values

#### env_set
Set an environment variable for the current process:
- **variable**: Variable name
- **value**: Variable value
- Sets environment variable for current session

### Service and Network

#### service_status
Check status of a system service (macOS/Linux):
- **service**: Service name
- Returns service status information

#### port_check
Check if a port is in use:
- **port**: Port number to check
- **host**: Host to check (default: localhost)
- Returns whether port is occupied

## Common Workflows

### System Monitoring
1. system_info - get overall system status
2. process_list - see running processes
3. disk_usage - check disk space
4. network_info - review network configuration

### Process Management
1. process_list - find target process
2. process_kill - terminate problematic processes
3. service_status - check service health

### Development Support
1. port_check - verify port availability
2. env_get - check environment configuration
3. system_exec - run build/test commands
4. env_set - configure runtime environment

### System Administration
1. system_exec - run administrative commands
2. service_status - monitor system services
3. disk_usage - track storage usage
4. process_list - monitor system load

## Security Considerations

### Command Execution
- system_exec runs with Claude's permissions
- Validate commands before execution
- Be cautious with user-provided input
- Consider using specific tools over general exec when possible

### Process Management
- process_kill can terminate any accessible process
- Verify PID before killing processes
- Use appropriate signals (SIGTERM vs SIGKILL)

### Environment Variables
- env_set only affects current process
- Changes don't persist across restarts
- Be careful with sensitive environment data

## Error Handling
- Comprehensive error reporting for failed operations
- Clear messages for permission issues
- Graceful handling of non-existent processes/services
- Detailed feedback on command execution results

The system server provides powerful automation capabilities with appropriate safeguards and detailed error reporting.
`;
        return {
          content: [{
            type: 'text',
            text: helpText
          }]
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [{
        type: 'text',
        text: `Error: ${error.message}`,
      }],
      isError: true,
    };
  }
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const result = await dispatchTool(request);
  // Best-effort: logging must never break a real tool call.
  try {
    noteCall('system', name, args || {}, result && result.isError ? 'failure' : 'success');
  } catch { /* swallow */ }
  return result;
});

// Start the server
const transport = new StdioServerTransport();
server.connect(transport);
console.error('mcp-system MCP server running on stdio');