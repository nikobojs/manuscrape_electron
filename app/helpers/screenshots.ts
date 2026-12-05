import {
  desktopCapturer,
  app,
  Notification,
  ipcMain,
  globalShortcut,
} from "electron";
import path from "path";
import { sleepAsync } from "./utils";
import { joinImagesVertically } from "./pythonBridge";
import { errorIcon } from "./icons";
import { blockhashData, hammingDistance } from "./blockhash-js";
import jpeg from "jpeg-js";
import fs from "fs";

function getScreenshotFromSource(
  source: Electron.DesktopCapturerSource,
  areaRect: Square,
): IScreenshot {
  const cropBegin = Date.now();

  // macOS returns an empty (0x0) thumbnail when screen recording permission
  // is not granted — and sometimes even when it is. Cropping an empty native
  // image can crash natively depending on the electron version, so bail out
  // with a proper error instead (caught by the screenshot handlers).
  const thumbnailSize = source.thumbnail.getSize();
  if (!thumbnailSize.width || !thumbnailSize.height) {
    throw new Error(
      "Screen capture returned an empty image. If screen recording permission was granted recently, restart ManuScrape and try again.",
    );
  }

  const image = source.thumbnail.crop(areaRect);
  const size = image.getSize();
  const buffer = image.toJPEG(100);
  const sizeKb = Math.floor(buffer.byteLength / 1024);

  const screenshot: IScreenshot = {
    image,
    size,
    sizeKb,
    buffer,
    source,
  };

  console.log(
    "Cropped screenshot and created img file: len=" +
      sizeKb +
      "kb, size=" +
      size.width +
      "x" +
      size.height,
    "- it took",
    Date.now() - cropBegin,
    "ms",
  );

  return screenshot;
}

function findCapturerSourceByDisplay(
  sources: Electron.DesktopCapturerSource[],
  targetDisplay: Electron.Display,
  targetDisplayIndex: number,
): Electron.DesktopCapturerSource {
  let screen = sources.find((s) => s.display_id == targetDisplay.id.toString());
  if (screen) {
    return screen;
  } else if (!screen && sources.length - 1 >= targetDisplayIndex) {
    return sources[targetDisplayIndex];
  } else {
    throw new Error("Screen was not found");
  }
}

async function captureScreenshot(
  areaRect: Square,
  activeScreen: Electron.Display,
  activeDisplayIndex: number,
): Promise<IScreenshot> {
  const fullsize = activeScreen.bounds;

  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: fullsize,
    fetchWindowIcons: false,
  });
  const displaySource = findCapturerSourceByDisplay(
    sources,
    activeScreen,
    activeDisplayIndex,
  );
  const screenshot = getScreenshotFromSource(displaySource, areaRect);
  return screenshot;
}

// returns true of other displays has negative x bounds
function primaryDisplayIsRight(allDisplays: Electron.Display[]): boolean {
  return !!allDisplays.find((d) => d.bounds.x < 0);
}

function getTempPath(): string {
  const fullPath = path.join(app.getPath("temp"), "manuscrape");
  if (!fs.existsSync(fullPath)) {
    fs.mkdirSync(fullPath);
  }
  return fullPath;
}

// remove leftover scrollshot images from previous sessions: all captured
// frames in the temp folder and joined results under userData
export function cleanupScrollshotLeftovers(): void {
  try {
    fs.rmSync(path.join(app.getPath("temp"), "manuscrape"), {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });

    // scrollshot result dirs are named after their creation timestamp and
    // contain an "output" folder — nothing else in userData matches that
    const userDataPath = app.getPath("userData");
    for (const entry of fs.readdirSync(userDataPath)) {
      const entryPath = path.join(userDataPath, entry);
      if (
        /^\d+$/.test(entry) &&
        fs.existsSync(path.join(entryPath, "output"))
      ) {
        fs.rmSync(entryPath, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    }
    console.info("user-data cleanup ok");
  } catch (err) {
    console.error("Failed to clean up leftover scrollshot files", err);
  }
}

export async function saveScreenshot(
  filename: string,
  buffer: string | NodeJS.ArrayBufferView,
  directory?: string | undefined,
): Promise<string> {
  let basepath = getTempPath();

  if (directory) {
    basepath = path.join(basepath, directory);
    fs.mkdirSync(basepath, { recursive: true });
  }

  const filepath = path.join(
    basepath,
    filename + "." + new Date().toISOString().replace(/\:/g, "") + ".jpg",
  );
  const writeBegin = Date.now();
  fs.writeFileSync(filepath, buffer);
  console.log(
    "Saved screenshot to file '" + filepath + "' - it took",
    Date.now() - writeBegin,
    "ms",
  );
  return filepath;
}

export async function quickScreenshot(
  area: Square,
  display: Electron.Display,
  displayIndex: number,
  _isCancelled: () => boolean,
): Promise<Buffer<ArrayBufferLike>> {
  const screenshot = await captureScreenshot(area, display, displayIndex);
  return screenshot.buffer;
}

export async function captureScrollshot(
  area: Square,
  display: Electron.Display,
  displayIndex: number,
  isCancelled: () => boolean,
): Promise<{
  dirname: string;
  lastSavePath: string;
  totalScreenshots: number;
}> {
  const maxScreenshots = 512;
  const maxRepeatedScreenshots = 50;
  const minimumCaptureDelay = 428;
  const hammeringDiffThreshold = 1000;
  const scrollShotId = new Date().getTime();
  const dirname = scrollShotId.toString();

  let repeatedScreenshots = 0;
  let lastSavePath: string = "";
  let userIsDone = false;
  let lastImageHash = null;
  let totalScreenshots = 0;

  // change shortcut so it saves instead of initiating a scrollshot
  globalShortcut.unregister("Alt+S");
  globalShortcut.register("Alt+S", () => (userIsDone = true));

  try {
    // run loop until canceled/finished by user or maximum screenshots reached
    while (totalScreenshots < maxScreenshots && !isCancelled()) {
      if (isCancelled()) {
        throw new Error("Cancelled");
      }

      // get time before screenshot is taken
      // NOTE: this is used further down to determine how long to wait between each loop cycle
      const beforeCapture = new Date().getTime();

      // capture, decode and hash image
      const { source, buffer } = await captureScreenshot(
        area,
        display,
        displayIndex,
      );
      const data = jpeg.decode(buffer);
      const imageHash = blockhashData(data, 128, 2);

      // get the distance to the last image captured
      let imageDiff;
      if (lastImageHash) {
        imageDiff = hammingDistance(imageHash, lastImageHash);
      }

      // get time after capture is done and measure how long it took
      const afterCapture = new Date().getTime();
      const captureTookMs = afterCapture - beforeCapture;

      // calculate the delay to wait to keep a fixed delay between screenshots
      const delay = Math.max(0, minimumCaptureDelay - captureTookMs);

      // save the screenshot if it is the first one or differs enough from the last saved one
      const isNewFrame =
        !lastImageHash ||
        (imageDiff !== undefined && imageDiff > hammeringDiffThreshold);

      if (isNewFrame) {
        repeatedScreenshots = 0;
        lastSavePath = await saveScreenshot(source.name, buffer, dirname);
        totalScreenshots++;
      } else {
        repeatedScreenshots++;
      }

      // update the last image captured hash to the new one
      lastImageHash = imageHash;

      // break after saving so the frame captured on the final cycle is not lost
      if (userIsDone || repeatedScreenshots > maxRepeatedScreenshots) {
        break;
      }

      // sleep the calculated delay to keep fixed delay between screenshots
      await sleepAsync(delay);
    }
  } catch (err) {
    // processScrollshot cleans the captured frames only after a successful
    // capture, so remove them here if the capture loop exits with an error
    fs.rmSync(path.join(getTempPath(), dirname), {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
    throw err;
  }

  return { dirname, lastSavePath, totalScreenshots };
}

// remove a finished scrollshot's image and any directories left around it
export function cleanupScrollshotFile(filePath: string): void {
  fs.rmSync(filePath, { force: true, maxRetries: 10, retryDelay: 100 });

  // walk up removing now-empty dirs, but only inside userData or the temp root
  const roots = [app.getPath("userData"), app.getPath("temp")];
  const root = roots.find((r) => filePath.startsWith(r + path.sep));
  if (!root) {
    return;
  }

  try {
    let dir = path.dirname(filePath);
    while (
      dir !== root &&
      fs.existsSync(dir) &&
      fs.readdirSync(dir).length === 0
    ) {
      fs.rmSync(dir, { maxRetries: 10, retryDelay: 100 });
      dir = path.dirname(dir);
    }
  } catch (err) {
    console.error("Failed to clean up scrollshot directories", err);
  }
}

export async function processScrollshot(
  dirname: string,
  lastSavePath: string,
  totalScreenshots: number,
  settings: ScrollshotSettings,
  isCancelled: () => boolean,
): Promise<string> {
  // if there are more than one screenshot, join the images and return path
  if (totalScreenshots > 1) {
    const resultImageDir = path.join(
      app.getPath("userData"),
      dirname,
      "output",
    );
    const resultImagePath = path.join(resultImageDir, "result.png");
    const screenshotsPath = path.join(getTempPath(), dirname);

    try {
      // create directory for the joined image
      fs.mkdirSync(resultImageDir, { recursive: true });
      await joinImagesVertically(screenshotsPath, resultImagePath, settings);
      return resultImagePath;
    } catch (err) {
      // no result was produced, so remove the output dir as well
      fs.rmSync(path.join(app.getPath("userData"), dirname), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
      new Notification({
        title: "Unable to process scrollshot :(",
        body: "Please scroll slowly either up or down",
        icon: errorIcon,
      }).show();
      throw new Error("Unable to join scrollshot images to one single image");
      // TODO: report error
    } finally {
      // remove all the single screenshots no matter if it went well joining them
      fs.rmSync(screenshotsPath, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  }
  // else if there is only one image, return its path
  else if (totalScreenshots === 1 && lastSavePath) {
    return lastSavePath;
  } else if (isCancelled()) {
    throw new Error("Cancelled");
  } else {
    throw new Error("Unable to save scroll shot!");
  }
}
