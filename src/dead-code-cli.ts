import { createPool } from './db/pool.js';
import { findDeadCode, listServices } from './db/index.js';

interface CliArgs {
  service?: string;
  maxUsage?: number;
  limit?: number;
}

export async function runDeadCodeCli(args: string[]): Promise<void> {
  const parsed: CliArgs = {};
  
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--service' && args[i + 1]) {
      parsed.service = args[++i];
    } else if (arg === '--max-usage' && args[i + 1]) {
      parsed.maxUsage = Number.parseInt(args[++i], 10);
    } else if (arg === '--limit' && args[i + 1]) {
      parsed.limit = Number.parseInt(args[++i], 10);
    }
  }

  const pool = createPool();
  
  try {
    const services = await listServices(pool);
    
    if (parsed.service && !services.includes(parsed.service)) {
      console.error(`Unknown service "${parsed.service}". Available services: ${services.join(', ')}`);
      process.exitCode = 1;
      return;
    }

    const maxUsage = parsed.maxUsage ?? 0;
    const limit = parsed.limit ?? 100;
    
    console.log(`Finding dead code${parsed.service ? ` in ${parsed.service}` : ''} with usage <= ${maxUsage}...\n`);
    
    const deadCode = await findDeadCode(pool, parsed.service, maxUsage, limit);
    
    if (deadCode.length === 0) {
      console.log('No dead code found. Great job! 🎉');
      return;
    }
    
    console.log(`Found ${deadCode.length} potentially unused exports:\n`);
    
    for (const item of deadCode) {
      console.log(`${item.service}:${item.path}`);
      console.log(`  ${item.type} ${item.name}`);
      console.log(`  usedBy: ${item.usedBy}`);
      if (item.description) {
        console.log(`  description: ${item.description}`);
      }
      console.log(`  signature: ${item.signature}`);
      console.log();
    }
    
    console.log(`\nNote: This tracks file-level imports, not individual export usage.`);
    console.log(`Exports in imported files may appear used even if not called.`);
  } finally {
    await pool.end();
  }
}
