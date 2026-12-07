const {createRequire} = require('node:module');
const {resolve} = require('node:path');
const {observer} = createRequire(resolve('package.json'))('mediasoup');
const emit = (event, data) => console.log(event, JSON.stringify(data));
observer.on('newworker', worker => {
  worker.observer.on('newrouter', router => {
    router.observer.on('newtransport', transport => {
    if (transport.type !== 'webrtc') return;
      transport.observer.on('newproducer', producer => {
        if (producer.kind !== 'video') return;
        producer.on('trace', trace => {
          if (trace.direction === 'out' && ['pli', 'fir'].includes(trace.type)) {
            emit('LAYER_FEEDBACK', {
              at: Date.now(), producer: producer.id, ssrc: trace.info.ssrc, type: trace.type,
            });
          }
        });
        void producer.enableTraceEvent(['pli', 'fir']).then(
          () => emit('LAYER_FEEDBACK_READY', {producer: producer.id}),
          () => emit('LAYER_FEEDBACK_ERROR', {producer: producer.id}),
        );
      });
    });
  });
});
