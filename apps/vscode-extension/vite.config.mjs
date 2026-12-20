export default {
  build: {
    outDir: "dist/ui",
    lib: {
      cssFileName: "chat",
      entry: "src/status.tsx",
      formats: ["es"],
      fileName: () => "status.js",
    },
  },
  define: { "process.env.NODE_ENV": '"production"' },
};
