/** Vite `?worker&url` imports: the URL of a separately bundled worker or worklet script. */
declare module '*?worker&url' {
  const url: string;
  export default url;
}
