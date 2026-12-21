import type {BrowserWindow, WebContents, WebFrameMain} from 'electron';

/** Bind queue mutations to the top-level trusted renderer, not an attached webview or subframe. */
export function trustedQueueFrame(sender:WebContents,frame:WebFrameMain|null,win:BrowserWindow|null,rendererUrl:string):boolean {
  return Boolean(win&&!win.isDestroyed()&&sender===win.webContents&&frame&&frame===win.webContents.mainFrame&&frame.url===rendererUrl);
}
