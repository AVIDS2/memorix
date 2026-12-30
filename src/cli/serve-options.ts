export const serveOptions = {
  meta: {
    name: 'serve',
    description: 'Start Memorix MCP Server on stdio transport',
  },
  args: {
    cwd: {
      type: 'string',
      description: 'Project working directory (defaults to process.cwd())',
      required: false,
    },
    'allow-untracked': {
      type: 'boolean',
      description: 'Allow non-git directories as untracked/ projects (default: false)',
      default: false,
    },
    mode: {
      type: 'string',
      description: 'Tool profile to expose (micro, lite, team, full; default: micro; coordination join remains explicit)',
      required: false,
    },
  },
} as const;
