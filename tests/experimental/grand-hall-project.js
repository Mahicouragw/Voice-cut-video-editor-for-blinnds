/* Experimental non-destructive Grand Hall settings model. NOT used by the
 * editor yet. Source files and unrelated clips are never changed. Explicitly
 * reject malformed settings and ambiguous clip IDs rather than resetting them.
 */
(function(root){
  'use strict';
  function resolve(project,target){
    if(!project || !project.originalAudio || typeof project.originalAudio!=='object' ||
       !Array.isArray(project.clips) || !target || typeof target!=='object') throw Error('Invalid Grand Hall project.');
    if(target.kind==='original')return {object:project.originalAudio,index:-1};
    if(target.kind!=='voiceover' || typeof target.id!=='string' || !target.id)throw Error('Select one voice-over.');
    const indexes=[];for(let i=0;i<project.clips.length;i++)if(project.clips[i]?.id===target.id)indexes.push(i);
    if(indexes.length!==1)throw Error('The selected voice-over is missing or ambiguous.');
    const index=indexes[0],clip=project.clips[index];
    if(clip.type!=='voiceover' || clip.isEnhancedOriginal)throw Error('Select a voice-over, not the original or another track.');
    return {object:clip,index};
  }
  function read(project,target,hall=root.VoiceCutGrandHall){
    if(!hall)throw Error('Grand Hall settings are unavailable.');
    const object=resolve(project,target).object;
    return hall.settings(object.grandHall===undefined ? {} : object.grandHall);
  }
  function write(project,target,value,hall=root.VoiceCutGrandHall){
    if(!hall)throw Error('Grand Hall settings are unavailable.');
    if(value===undefined)throw Error('Grand Hall settings are required.');
    const {object,index}=resolve(project,target),settings=hall.settings(value);
    if(index<0)return {...project,originalAudio:{...object,grandHall:settings}};
    const clips=project.clips.slice();clips[index]={...object,grandHall:settings};
    return {...project,clips};
  }
  const api={read,write};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else root.VoiceCutExperimentalHallProject=api;
})(globalThis);
