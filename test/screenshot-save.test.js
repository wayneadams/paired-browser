import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareScreenshotPath, saveScreenshot } from '../src/screenshots.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X2dXkAAAAASUVORK5CYII=';
const image={mimeType:'image/png',data};
async function fixture(t){
  const scratch=path.join(root,'scratch');await fs.mkdir(scratch,{recursive:true});
  const temp=await fs.mkdtemp(path.join(scratch,'screenshots-'));const workspace=path.join(temp,'workspace'),outside=path.join(temp,'outside');await fs.mkdir(workspace);await fs.mkdir(outside);
  t.after(async()=>{const resolved=path.resolve(temp);assert.ok(resolved.startsWith(path.resolve(scratch)+path.sep));await fs.rm(resolved,{recursive:true,force:true});await fs.rmdir(scratch).catch(()=>{});});
  return {temp,workspace,outside};
}
test('relative screenshot path creates nested parents and reports saved PNG metadata',async t=>{
  const f=await fixture(t);const target=await prepareScreenshotPath('review/figures/example.png',f.workspace);const saved=await saveScreenshot(image,target);
  assert.equal(saved.savedPath,path.join(await fs.realpath(f.workspace),'review','figures','example.png'));assert.equal(saved.width,1);assert.equal(saved.height,1);
  assert.deepEqual(await fs.readFile(saved.savedPath),Buffer.from(data,'base64'));assert.equal(saved.bytesSaved,Buffer.from(data,'base64').length);
});
test('absolute workspace paths are supported and existing files are never overwritten',async t=>{
  const f=await fixture(t);const file=path.join(f.workspace,'image.png');const target=await prepareScreenshotPath(file,f.workspace);await saveScreenshot(image,target);
  await assert.rejects(prepareScreenshotPath(file,f.workspace),{code:'SCREENSHOT_EXISTS'});
  await assert.rejects(saveScreenshot(image,target),{code:'SCREENSHOT_EXISTS'});assert.deepEqual(await fs.readFile(file),Buffer.from(data,'base64'));
});
test('outside-workspace and traversal paths are rejected without creating files',async t=>{
  const f=await fixture(t);for(const destination of [path.join(f.outside,'outside.png'),'../outside/traversal.png'])await assert.rejects(prepareScreenshotPath(destination,f.workspace),{code:'SCREENSHOT_OUTSIDE_WORKSPACE'});
  assert.deepEqual(await fs.readdir(f.outside),[]);
});
test('junction/symlink directory escapes are rejected before saving',async t=>{
  const f=await fixture(t);const link=path.join(f.workspace,'linked');await fs.symlink(f.outside,link,process.platform==='win32'?'junction':'dir');
  await assert.rejects(prepareScreenshotPath(path.join(link,'image.png'),f.workspace),{code:'SCREENSHOT_OUTSIDE_WORKSPACE'});assert.deepEqual(await fs.readdir(f.outside),[]);
});
test('an existing linked destination cannot overwrite its target',async t=>{
  const f=await fixture(t);const target=path.join(f.outside,'private.png');await fs.writeFile(target,'original');
  // A hardlink is enough to prove exclusive creation never follows/overwrites an existing destination.
  const link=path.join(f.workspace,'linked.png');await fs.link(target,link);
  await assert.rejects(prepareScreenshotPath(link,f.workspace),{code:'SCREENSHOT_EXISTS'});assert.equal(await fs.readFile(target,'utf8'),'original');
});
test('late-created destinations are protected by exclusive write',async t=>{
  const f=await fixture(t);const file=path.join(f.workspace,'race.png');const target=await prepareScreenshotPath(file,f.workspace);await fs.writeFile(file,'user file');
  await assert.rejects(saveScreenshot(image,target),{code:'SCREENSHOT_EXISTS'});assert.equal(await fs.readFile(file,'utf8'),'user file');
});
test('invalid PNG and non-PNG MIME fail without creating directories',async t=>{
  const f=await fixture(t);const target=await prepareScreenshotPath('unused/image.png',f.workspace);
  for(const bad of [{mimeType:'image/jpeg',data},{mimeType:'image/png',data:'aW1hZ2U='},{mimeType:'image/png',data:Buffer.from(data,'base64').subarray(0,30).toString('base64')}])await assert.rejects(saveScreenshot(bad,target),{code:'INVALID_SCREENSHOT'});
  assert.deepEqual(await fs.readdir(f.workspace),[]);
});
test('screenshot path requires valid PNG filename and valid folder segments',async t=>{
  const f=await fixture(t);for(const destination of ['','image.jpg','bad\0.png','CON.png','reserved/../NUL.png','bad./image.png','new:stream/image.png'])await assert.rejects(prepareScreenshotPath(destination,f.workspace),{code:'INVALID_SCREENSHOT_PATH'},destination);
});
test('saved workspace resolves relative screenshot paths from declared first folder, not config parent',async t=>{
  const f=await fixture(t);const config=path.join(f.temp,'saved.code-workspace');await fs.writeFile(config,'{"folders":[{"path":"workspace"}],}');
  const saved=await saveScreenshot(image,await prepareScreenshotPath('image.png',config));assert.equal(saved.savedPath,path.join(await fs.realpath(f.workspace),'image.png'));
  await assert.rejects(prepareScreenshotPath(path.join(f.outside,'other.png'),config),{code:'SCREENSHOT_OUTSIDE_WORKSPACE'});
});
