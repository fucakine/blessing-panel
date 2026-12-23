export interface NodeBuildInput {
  name: string;
  host: string;
  port: number;
  protocol: 'vless' | 'vmess' | 'trojan';
  transport: 'tcp' | 'ws' | 'grpc';
  security: 'reality' | 'tls' | 'none';
  credential: string; // UUID for vless/vmess, password for trojan
  params: Record<string, unknown>;
}

export function buildXrayInbound(input: NodeBuildInput): Record<string, unknown> {
  const { protocol, transport, security, port, credential, params } = input;

  let settings: Record<string, unknown> = {};
  if (protocol === 'vless') {
    const flow = security === 'reality' ? String(params.flow || 'xtls-rprx-vision') : '';
    settings = {
      clients: [
        {
          id: credential,
          ...(flow ? { flow } : {})
        }
      ],
      decryption: 'none'
    };
  } else if (protocol === 'vmess') {
    settings = {
      clients: [
        {
          id: credential,
          alterId: Number(params.alterId ?? 0)
        }
      ]
    };
  } else if (protocol === 'trojan') {
    settings = {
      clients: [{ password: credential }]
    };
  }

  const streamSettings: Record<string, unknown> = {
    network: transport
  };

  if (transport === 'ws') {
    streamSettings.wsSettings = {
      path: String(params.path || '/ws')
    };
  } else if (transport === 'grpc') {
    streamSettings.grpcSettings = {
      serviceName: String(params.serviceName || 'grpc')
    };
  }

  if (security === 'reality') {
    streamSettings.security = 'reality';
    const sni = String(params.sni || 'www.fastly.com');
    const sid = String(params.shortId || '').trim();
    streamSettings.realitySettings = {
      show: false,
      dest: String(params.dest || `${sni}:443`),
      xver: 0,
      serverNames: [sni],
      privateKey: String(params.privateKey || ''),
      shortIds: sid ? [sid] : ['']
    };
  } else if (security === 'tls') {
    streamSettings.security = 'tls';
    streamSettings.tlsSettings = {
      certificates: [
        {
          certificateFile: String(params.certPath || '/etc/ssl/panel/fullchain.pem'),
          keyFile: String(params.keyPath || '/etc/ssl/panel/privkey.pem')
        }
      ]
    };
  } else {
    streamSettings.security = 'none';
  }

  return {
    tag: `inbound-${port}`,
    listen: '0.0.0.0',
    port,
    protocol,
    settings,
    streamSettings,
    sniffing: {
      enabled: true,
      destOverride: ['http', 'tls', 'quic']
    }
  };
}

export function buildXrayServerConfig(inbounds: Record<string, unknown>[]): string {
  const config = {
    log: {
      loglevel: 'warning'
    },
    stats: {},
    api: {
      tag: 'api',
      services: ['StatsService']
    },
    policy: {
      system: {
        statsInboundUplink: true,
        statsInboundDownlink: true
      }
    },
    inbounds: [
      ...inbounds,
      {
        tag: 'api',
        listen: '127.0.0.1',
        port: 10085,
        protocol: 'dokodemo-door',
        settings: {
          address: '127.0.0.1'
        }
      }
    ],
    outbounds: [
      {
        protocol: 'freedom',
        tag: 'direct'
      },
      {
        protocol: 'blackhole',
        tag: 'block'
      }
    ],
    routing: {
      rules: [
        {
          inboundTag: ['api'],
          outboundTag: 'api',
          type: 'field'
        }
      ]
    }
  };
  return JSON.stringify(config, null, 2);
}

export function buildShareUri(input: NodeBuildInput): string {
  const { name, host, port, protocol, transport, security, credential, params } = input;
  const tag = encodeURIComponent(name);

  if (protocol === 'vmess') {
    const vmessObj = {
      v: '2',
      ps: name,
      add: host,
      port: String(port),
      id: credential,
      aid: String(params.alterId ?? 0),
      net: transport,
      type: 'none',
      host: String(params.sni || ''),
      path: transport === 'ws' ? String(params.path || '/ws') : '',
      tls: security === 'tls' ? 'tls' : ''
    };
    const json = JSON.stringify(vmessObj);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return `vmess://${btoa(bin)}`;
  }

  const query = new URLSearchParams();
  query.set('type', transport);

  if (security === 'reality') {
    query.set('security', 'reality');
    query.set('sni', String(params.sni || 'www.fastly.com'));
    query.set('fp', String(params.fingerprint || 'chrome'));
    query.set('pbk', String(params.publicKey || ''));
    if (params.shortId && String(params.shortId).trim()) {
      query.set('sid', String(params.shortId).trim());
    }
    if (params.flow) query.set('flow', String(params.flow));
  } else if (security === 'tls') {
    query.set('security', 'tls');
    if (params.sni) query.set('sni', String(params.sni));
    if (params.fingerprint) query.set('fp', String(params.fingerprint));
  } else {
    query.set('security', 'none');
  }

  if (transport === 'ws') {
    query.set('path', String(params.path || '/ws'));
  } else if (transport === 'grpc') {
    query.set('serviceName', String(params.serviceName || 'grpc'));
  }

  return `${protocol}://${encodeURIComponent(credential)}@${host}:${port}?${query.toString()}#${tag}`;
}
