/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  experimental: {
    proxyTimeout: 1000 * 120,
  },
  typescript: {
    // Type checking costs ~30s of every image build. CI/devs run
    // `tsc --noEmit` before pushing; do not rely on the build to catch types.
    ignoreBuildErrors: true,
  },
  // Skip build-only tooling when tracing the standalone output; it is never
  // loaded at runtime and slows the "Collecting build traces" step.
  outputFileTracingExcludes: {
    "*": [
      "**/node_modules/@swc/core*/**",
      "**/node_modules/@esbuild/**",
      "**/node_modules/esbuild/**",
      "**/node_modules/typescript/**",
      "**/node_modules/.pnpm/typescript@*/**",
      "**/node_modules/.pnpm/@swc+core*/**",
      "**/node_modules/.pnpm/@esbuild+*/**",
      "**/node_modules/.pnpm/esbuild@*/**",
    ],
  },
  eslint: {
    // `next build` lint only emits warnings for this repo and costs ~40s of
    // every image build. Type checking stays enabled; run ESLint separately.
    ignoreDuringBuilds: true,
  },
  async rewrites() {
    // Use localhost for rewrites since frontend and backend run in the same container
    const backendUrl = "http://localhost:12009";

    return [
      {
        source: "/health",
        destination: `${backendUrl}/health`,
      },
      // OAuth endpoints - proxy all oauth paths
      {
        source: "/oauth/:path*",
        destination: `${backendUrl}/oauth/:path*`,
      },
      {
        source: "/integrations/google/:path*",
        destination: `${backendUrl}/integrations/google/:path*`,
      },
      // Well-known endpoints - proxy all well-known paths
      {
        source: "/.well-known/:path*",
        destination: `${backendUrl}/.well-known/:path*`,
      },
      // Auth API endpoints
      {
        source: "/api/auth/:path*",
        destination: `${backendUrl}/api/auth/:path*`,
      },
      // Register endpoint for dynamic client registration
      {
        source: "/register",
        destination: `${backendUrl}/api/auth/register`,
      },
      {
        source: "/trpc/:path*",
        destination: `${backendUrl}/trpc/frontend/:path*`,
      },
      {
        source: "/mcp-proxy/:path*",
        destination: `${backendUrl}/mcp-proxy/:path*`,
      },
      {
        source: "/metamcp/:path*",
        destination: `${backendUrl}/metamcp/:path*`,
      },
      {
        source: "/service/:path*",
        destination: "https://metatool-service.jczstudio.workers.dev/:path*",
      },
    ];
  },
};

export default nextConfig;
