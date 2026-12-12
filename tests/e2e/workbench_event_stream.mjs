import assert from "node:assert/strict";
import { request } from "node:http";

export function openStream(port, token, lastId, topics="selection") {
  return new Promise((resolve,reject)=>{
    const headers={authorization:"Bearer "+token};
    if(lastId!==undefined)headers["Last-Event-ID"]=String(lastId);
    const req=request({hostname:"127.0.0.1",port,path:"/api/workbench/events?topics="+topics,headers,agent:false},res=>{
      if(res.statusCode!==200){res.resume();reject(new Error("SSE status "+res.statusCode));return;}
      assert.equal(res.headers["transfer-encoding"],undefined,"Tcl reads close-delimited SSE without chunk framing");
      let buffer="",waiter;
      const queue=[];
      res.setEncoding("utf8");
      res.on("data",chunk=>{
        buffer+=chunk;
        let end;
        while((end=buffer.indexOf("\n\n"))>=0){
          const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
          const data=/^data: (.*)$/m.exec(frame);
          if(!data)continue;
          const event=JSON.parse(data[1]);
          assert.equal(Number(/^id: (\d+)$/m.exec(frame)[1]),event.eventId);
          assert.equal(/^event: (.*)$/m.exec(frame)[1],event.type);
          if(waiter){const consume=waiter;waiter=null;consume(event);}else queue.push(event);
        }
      });
      res.on("error",()=>{});
      resolve({close(){req.destroy();res.destroy();},next(){
        if(queue.length)return Promise.resolve(queue.shift());
        return new Promise((yes,no)=>{
          const timer=setTimeout(()=>{waiter=null;no(new Error("SSE event timeout"));},2000);
          waiter=value=>{clearTimeout(timer);yes(value);};
        });
      },queue});
    });
    req.on("error",reject);req.end();
  });
}
