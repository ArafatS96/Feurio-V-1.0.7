// Owner-only event stream. Never keep a response after a disconnect, even if
// the connection was closed while the administrator lookup was still pending.
export class LiveFeed {
  clients = new Set();
  #stops = new Map();
  #pressure = new Map();

  remove(res, revoked=false) {
    const stop=this.#stops.get(res);
    if (!stop) return;
    stop();
    if (!res.destroyed && !res.writableEnded) {
      try { res.end(revoked ? 'event: revoked\ndata: {}\n\n' : ''); }
      catch { res.destroy(); }
    }
  }

  close(revoked=false) {
    for (const res of this.clients) this.remove(res,revoked);
    this.#pressure.clear();
  }

  send(res,text) {
    if (!this.clients.has(res)) return;
    if (res.destroyed || res.writableEnded) return this.remove(res);
    // A stalled phone must not cause an unbounded outgoing buffer.
    if (res.writableNeedDrain) {
      const now=Date.now();
      if (!this.#pressure.has(res)) this.#pressure.set(res,now);
      if (now-this.#pressure.get(res)>=30000) {
        this.remove(res);
        res.destroy();
      }
      return;
    }
    this.#pressure.delete(res);
    try { res.write(text); } catch { this.remove(res); }
  }

  notify(channel) {
    if (!this.clients.size) return;
    const text='data: '+JSON.stringify({channel})+'\n\n';
    for (const res of this.clients) this.send(res,text);
  }

  open(res, valid, admin) {
    if (res.destroyed || res.writableEnded || res.closed) return;
    while (this.clients.size>=3) this.remove(this.clients.values().next().value);
    let timer;
    const stop=()=>{
      clearTimeout(timer);
      this.clients.delete(res);
      this.#stops.delete(res);
      this.#pressure.delete(res);
      res.off('close',stop);
      res.off('finish',stop);
      res.off('error',stop);
    };
    this.#stops.set(res,stop);
    this.clients.add(res);
    res.once('close',stop);
    res.once('finish',stop);
    res.once('error',stop);
    const schedule=()=>{
      if (this.clients.has(res)) timer=setTimeout(ping,18000).unref();
    };
    const ping=async()=>{
      if (res.destroyed || res.writableEnded) return stop();
      try {
        if (!valid() || !await admin() || !valid()) return this.remove(res,true);
        this.send(res,': ping\n\n');
        schedule();
      } catch { this.remove(res); }
    };
    try {
      res.writeHead(200,{'Content-Type':'text/event-stream','X-Accel-Buffering':'no'});
      this.send(res,': ready\n\n');
      schedule();
    } catch { stop();res.destroy(); }
  }
}
