import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        // 拆开体积较大的依赖，避免入口包与按需加载的 3D 预览包超过默认 500 kB 提示线。
        codeSplitting: {
          groups: [
            { name: "three", test: /node_modules[\\/]three[\\/]/, priority: 30 },
            { name: "skinview", test: /node_modules[\\/](skinview3d|skinview-utils)[\\/]/, priority: 20 },
            { name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 10 },
            { name: "vendor", test: /node_modules[\\/]/, priority: 1 },
          ],
        },
      },
    },
  },
  server: {
    watch: {
      // WebView2 数据目录在项目根下，被浏览器进程锁定；target/gen 体积大，都不参与热更新。
      ignored: [
        '**/.tmp-webview*',
        '**/.tmp-webview*/**',
        '**/src-tauri/target/**',
        '**/src-tauri/gen/**',
      ],
    },
  },
})
