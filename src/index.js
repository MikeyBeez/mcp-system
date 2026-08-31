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
// WHAT THIS SERVER ADVERTISES (2026-08-30).
//
// Measured over the ledger's whole history: system_exec had 2,542 calls and
// system_info had 1. The other nine tools -- process_list, process_kill,
// env_get, env_set, service_status, port_check, disk_usage, network_info,
// system_help -- had ZERO, ever. They are not rare-but-needed. They are
// REDUNDANT: ps, kill, env, launchctl, lsof, df and uname all run through the
// shell that is already the most-used tool in the system, and that is in fact
// how every one of those jobs got done.
//
// A tool schema is paid for in the context window on EVERY turn of EVERY
// session whether or not anyone calls it, and a longer menu measurably hurts
// selection as well -- the model does not reach for a tool merely because it is
// on the list. So the menu shrinks to the one tool that does the work.
//
// The HANDLERS ARE UNTOUCHED. Only the advertised schema changes, which is the
// same reversible pattern as the EDIT_LINE / EDIT_SURFACE / READINESS_TOOL
// gates in the SWE harness: set SYSTEM_ALL_TOOLS=1 to get the full menu back
// with no code change.
const WITHHELD_TOOLS = new Set([
  'process_list', 'process_kill', 'env_get', 'env_set', 'service_status',
  'port_check', 'disk_usage', 'network_info', 'system_info', 'system_help',
]);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const ALL_TOOLS = [
      {
        name: 'system_exec',
        description: 'Run a shell command ON MIKEY\'S REAL MAC (Schmooey.local, as user bard) -- NOT in a sandbox. This is the workhorse: it reaches his LAN, his SSH keys, his authenticated git and gh, brew, npm, uv, launchctl, and every file on the machine. USE THIS whenever a built-in Bash or Read/Write fails with "outside connected folders", "No such file or directory", or has no network route -- those built-ins run in an isolated cloud VM that is not his computer, so their failure is NOT evidence the file or host is unreachable. Also the way to reach the GPU box: ssh user@192.168.x.x. Standing preference from Mikey: do not tell him what to run, just run it. For CHANGING the contents of a source file, prefer safe_edit over echo/sed through here.',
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
        description: 'Get system information (os, cpu, memory, disk, network) as structured fields. Only useful when you want ONE of those facts without parsing -- for anything else, and for anything not on this fixed list, use system_exec and run the real command.',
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
        description: 'List running processes, optionally filtered by name. Handy for "is this server actually running", but note that a process EXISTING is not proof it is healthy or that it is the version you just edited -- an MCP server keeps running the code it was launched with until Claude Desktop is fully quit and reopened.',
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
        description: 'Kill a process by PID. DESTRUCTIVE and not undoable. Never kill an MCP server process to "restart" it -- Claude Desktop owns those and will not respawn them, so the tools simply vanish for the rest of the session; a real restart means quitting and reopening the app. Get the PID from process_list first, and be sure it is the process you think it is.',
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
        description: 'Get environment variables of THIS SERVER process, not of a login shell. They differ: a server launched by Claude Desktop inherits a minimal environment, which is why absolute paths like /opt/homebrew/bin/node are needed in scripts it runs. To see what an interactive shell would have, run system_exec with a login shell instead.',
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
        description: 'Set an environment variable for the CURRENT SERVER PROCESS ONLY. It does not reach your shell, other MCP servers, or anything launched later, and it is gone at the next restart. Almost never what you want -- to give a command an environment, pass env to system_exec.',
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
        description: 'Check whether a launchd (macOS) or systemd (Linux) service is loaded and running. Use it before concluding a background job is dead -- and remember that LOADED is not RUNNING and not HEALTHY: a service can be loaded, crash on every launch, and still report loaded.',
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
        description: 'Check whether a TCP port has a listener. The fast way to answer "is that server up" without starting anything. A port being open proves only that SOMETHING is listening -- not that it is the service you expect or that it is answering correctly.',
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
        description: 'Disk usage for a path, as structured fields. Worth checking before a build, a model download, or anything that writes GBs -- Schmooey is a 16 GB Mac mini and space has been tight. For per-directory sizes (what is actually eating the disk) use system_exec with du.',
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
        description: 'Network interface information for this Mac. Use it to confirm the machine is on the LAN before blaming a remote host. To test whether the GPU box is actually reachable, this will not tell you -- use system_exec with ping -c2 or arp, where an incomplete ARP entry means the host is off the LAN entirely.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'system_help',
        description: 'Full documentation for every tool in this server, with examples. Cheaper than guessing at arguments, but you rarely need it now that each tool describes its own boundaries.',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      }
  ];
  return {
    tools: process.env.SYSTEM_ALL_TOOLS === '1'
      ? ALL_TOOLS
      : ALL_TOOLS.filter((t) => !WITHHELD_TOOLS.has(t.name)),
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