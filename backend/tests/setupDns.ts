import { beforeEach } from 'vitest';
import { clearSharedHostCache, dnsResolver } from '../src/urls.js';

/**
 * Tests never use the real DNS: every name resolves to a documentation-style public address unless a test spies
 * on `dnsResolver.lookup` with its own table (ssrf.test.ts). Names under `.lan.test` resolve to the LAN.
 */
dnsResolver.lookup = async (host: string) => (host.endsWith('.lan.test') ? ['192.168.1.1'] : ['93.184.216.34']);

beforeEach(() => clearSharedHostCache());
