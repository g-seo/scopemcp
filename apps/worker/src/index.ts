export { ScopeMcpDurableObject } from './durable-object.js';

export default {
  fetch(request, env) {
    return env.SCOPEMCP.get(env.SCOPEMCP.idFromName('scopemcp')).fetch(request);
  },
} satisfies ExportedHandler<Env>;
