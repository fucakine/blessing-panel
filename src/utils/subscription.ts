export interface DeployedNodeRow {
  id: string;
  vps_id: string;
  name: string;
  protocol: string;
  host: string;
  port: number;
  credential: string;
  node_params_json: string;
  share_uri: string;
  enabled: number;
}

function encodeBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function formatSubscription(
  nodes: DeployedNodeRow[],
  format: string
): { contentType: string; body: string } {
  const fmt = format.toLowerCase();

  if (fmt === 'clash' || fmt === 'mihomo' || fmt === 'yaml') {
    const proxies: string[] = [];
    const names: string[] = [];

    for (const node of nodes) {
      let params: Record<string, unknown> = {};
      try {
        params = JSON.parse(node.node_params_json || '{}');
      } catch {
        params = {};
      }
      const safeName = node.name.replace(/"/g, '\\"');
      names.push(`      - "${safeName}"`);

      const lines: string[] = [
        `  - name: "${safeName}"`,
        `    type: ${node.protocol}`,
        `    server: ${node.host}`,
        `    port: ${node.port}`
      ];

      if (node.protocol === 'vless' || node.protocol === 'vmess') {
        lines.push(`    uuid: ${node.credential}`);
      } else if (node.protocol === 'trojan') {
        lines.push(`    password: ${node.credential}`);
      }

      if (node.protocol === 'vmess') {
        lines.push(`    alterId: ${Number(params.alterId ?? 0)}`);
        lines.push(`    cipher: auto`);
      }

      const transport = String(params.transport || 'tcp');
      const security = String(params.security || 'none');
      lines.push(`    network: ${transport}`);

      if (security === 'tls' || security === 'reality') {
        lines.push(`    tls: true`);
        if (params.sni) lines.push(`    servername: ${params.sni}`);
        lines.push(`    client-fingerprint: ${params.fingerprint || 'chrome'}`);
        if (node.protocol === 'vless' && params.flow) {
          lines.push(`    flow: ${params.flow}`);
        }
      }

      if (security === 'reality') {
        lines.push(`    reality-opts:`);
        lines.push(`      public-key: ${params.publicKey || ''}`);
        lines.push(`      short-id: ${params.shortId || ''}`);
      }

      if (transport === 'ws') {
        lines.push(`    ws-opts:`);
        lines.push(`      path: ${params.path || '/ws'}`);
      }

      proxies.push(lines.join('\n'));
    }

    const yaml = [
      'mixed-port: 7890',
      'allow-lan: false',
      'mode: rule',
      'log-level: info',
      'proxies:',
      proxies.length ? proxies.join('\n') : '  []',
      'proxy-groups:',
      '  - name: "Proxy"',
      '    type: select',
      '    proxies:',
      ...(names.length ? names : ['      - DIRECT']),
      'rules:',
      '  - GEOIP,CN,DIRECT',
      '  - MATCH,Proxy'
    ].join('\n');

    return { contentType: 'text/yaml; charset=utf-8', body: yaml };
  }

  if (fmt === 'singbox' || fmt === 'json') {
    const outbounds = nodes.map((node) => {
      let params: Record<string, unknown> = {};
      try {
        params = JSON.parse(node.node_params_json || '{}');
      } catch {
        params = {};
      }
      const base: Record<string, unknown> = {
        type: node.protocol,
        tag: node.name,
        server: node.host,
        server_port: node.port
      };
      if (node.protocol === 'trojan') {
        base.password = node.credential;
      } else {
        base.uuid = node.credential;
        if (node.protocol === 'vless' && params.flow) {
          base.flow = params.flow;
        }
      }
      const security = String(params.security || 'none');
      if (security === 'tls' || security === 'reality') {
        base.tls = {
          enabled: true,
          server_name: params.sni || node.host,
          utls: { enabled: true, fingerprint: params.fingerprint || 'chrome' },
          ...(security === 'reality'
            ? {
                reality: {
                  enabled: true,
                  public_key: params.publicKey || '',
                  short_id: params.shortId || ''
                }
              }
            : {})
        };
      }
      if (params.transport === 'ws') {
        base.transport = {
          type: 'ws',
          path: params.path || '/ws'
        };
      }
      return base;
    });

    return {
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(
        {
          outbounds: [
            { type: 'selector', tag: 'proxy', outbounds: nodes.map((n) => n.name) },
            ...outbounds,
            { type: 'direct', tag: 'direct' }
          ]
        },
        null,
        2
      )
    };
  }

  // Default: Base64 universal subscription
  const rawList = nodes.map((n) => n.share_uri).join('\n');
  return {
    contentType: 'text/plain; charset=utf-8',
    body: encodeBase64Utf8(rawList)
  };
}
