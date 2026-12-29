/** There is no disk in the browser: nothing exists, so there are no symlinks to follow. */
export const existsSync = () => false;
export const realpathSync = (path: string) => path;
export const readFileSync = (): never => {
  throw new Error("Not available in the browser");
};
export default { existsSync, realpathSync, readFileSync };
