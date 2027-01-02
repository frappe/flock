export const gatewayOrigin=`http://127.0.0.1:${process.env.SERVER_PORT??7880}`;
export const signalUrl=`ws://127.0.0.1:${process.env.SERVER_PORT??7880}/signal`;
export const enginePage=`http://127.0.0.1:${process.env.ENGINE_PAGE_PORT??7894}`;
export const demoOrigin=`http://127.0.0.1:${process.env.DEMO_PORT??7881}`;
export const turnPort=Number(process.env.TURN_PORT??3478),turnTlsPort=Number(process.env.TURN_TLS_PORT??5349);
export const turnUdpUrl=`turn:127.0.0.1:${turnPort}?transport=udp`;
