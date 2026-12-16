/* Experimental preview routing. Not loaded by the editor. A stable input and
 * output let a caller change a single voice track without touching music.
 * Replacement silences dry and wet and destroys prior history; resuming starts
 * a fresh graph. The caller must schedule changes on the intended audio clock.
 */
(function(root){
  'use strict';
  function create(context,value,hall=root.VoiceCutGrandHall){
    if(!context || !hall)throw new Error('Grand Hall preview is unavailable.');
    const input=context.createGain(),output=context.createGain(),keepAlive=context.createGain();
    // A disconnected source can stop advancing while its replacement gate is
    // closed. Keep a silent route to the destination so the source clock keeps
    // moving, without allowing any dry sound or old tail through.
    keepAlive.gain.value=0;input.connect(keepAlive).connect(output);
    let current=null, settings=hall.settings(value), replaced=false, disposed=false;
    function check(){if(disposed)throw new Error('Grand Hall preview is closed.');}
    function build(config){
      if(config.enabled)return hall.createGraph(context,config);
      const passthrough=context.createGain();
      return {input:passthrough,output:passthrough,dispose(){passthrough.disconnect();}};
    }
    // Attach the new graph before detaching the old one so a construction
    // error leaves the old route intact. All rewiring is synchronous.
    function install(config){
      const next=build(config);
      try{input.connect(next.input);next.output.connect(output);}
      catch(e){try{input.disconnect(next.input);}catch(_){}try{next.dispose();}catch(_){}throw e;}
      if(current){try{input.disconnect(current.input);}catch(_){}try{current.output.disconnect(output);}catch(_){}current.dispose();}
      current=next;
    }
    function clear(){if(current){try{input.disconnect(current.input);}catch(_){}try{current.output.disconnect(output);}catch(_){}current.dispose();current=null;}}
    try{install(settings);}catch(e){input.disconnect();keepAlive.disconnect();output.disconnect();throw e;}
    return {
      input,output,
      update(value){check();const next=hall.settings(value);if(!replaced)install(next);settings=next;},
      setReplacement(active){
        check();if(typeof active!=='boolean')throw new Error('Invalid replacement state.');
        if(active===replaced)return;
        if(active){clear();replaced=true;}
        else {install(settings);replaced=false;}
      },
      reset(){check();if(!replaced)install(settings);},
      dispose(){if(disposed)return;disposed=true;clear();input.disconnect();keepAlive.disconnect();output.disconnect();}
    };
  }
  const api={create};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else root.VoiceCutExperimentalHallPreview=api;
})(globalThis);
