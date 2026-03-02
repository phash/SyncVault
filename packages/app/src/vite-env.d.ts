/// <reference types="vite/client" />

// Vite ?url query imports — return the resolved URL of the asset as a string
declare module '*.png?url' {
  const url: string;
  export default url;
}

declare module '*.jpg?url' {
  const url: string;
  export default url;
}

declare module '*.svg?url' {
  const url: string;
  export default url;
}
