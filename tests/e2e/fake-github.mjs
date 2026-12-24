// Minimal GitHub REST API stand-in for end-to-end tests: only the endpoints GitVault calls.
import { createServer } from 'node:http';

/**
 * @param {{ tokens: Record<string, { login: string, id: number }>, repos: Array<{ id: number, owner: string, ownerType?: string,
 *   name: string, private?: boolean, defaultBranch?: string, access: Record<string, 'pull' | 'push'>, branches: () => Array<{ name: string, sha: string }> }> }} world
 */
export function startFakeGitHub(world, port = 0) {
  const server = createServer((req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'x-ratelimit-remaining': '4999', ...headers });
      res.end(JSON.stringify(body));
    };
    const auth = /^(?:Bearer|token) (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const user = auth ? world.tokens[auth] : undefined;
    if (!user) return send(401, { message: 'Bad credentials' });
    const url = new URL(req.url, 'http://x');
    const visible = (r) => r.access[auth] !== undefined;
    const view = (r) => ({
      id: r.id, name: r.name, owner: { login: r.owner, type: r.ownerType ?? 'User' }, private: r.private ?? true,
      visibility: r.private === false ? 'public' : 'private', default_branch: r.defaultBranch ?? 'main', archived: false,
      permissions: { pull: true, push: r.access[auth] === 'push', admin: false },
    });
    let m;
    if (url.pathname === '/user') return send(200, { login: user.login, id: user.id }, { 'github-authentication-token-expiration': '2027-06-30 00:00:00 UTC' });
    if (url.pathname === '/user/repos') return send(200, world.repos.filter(visible).map(view));
    if ((m = /^\/repositories\/(\d+)$/.exec(url.pathname))) {
      const r = world.repos.find((x) => x.id === Number(m[1]) && visible(x));
      return r ? send(200, view(r)) : send(404, { message: 'Not Found' });
    }
    if ((m = /^\/repos\/([^/]+)\/([^/]+)\/branches$/.exec(url.pathname))) {
      const r = world.repos.find((x) => x.owner === m[1] && x.name === m[2] && visible(x));
      return r ? send(200, r.branches().map((b) => ({ name: b.name, commit: { sha: b.sha } }))) : send(404, { message: 'Not Found' });
    }
    if ((m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname))) {
      const r = world.repos.find((x) => x.owner === m[1] && x.name === m[2] && visible(x));
      return r ? send(200, view(r)) : send(404, { message: 'Not Found' });
    }
    send(404, { message: 'Not Found' });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}
