/** @type {import('next').NextConfig} */
const nextConfig = {
  // `next dev` otherwise writes an AGENTS.md into the project
  // (agent rules and upgrade instructions, switched off separately)
  agentRules: false,
  experimental: { agentUpgrade: false },
  images: {
    unoptimized: true,
  },
}

export default nextConfig
