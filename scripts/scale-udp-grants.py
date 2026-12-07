import socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
for opt in [socket.SO_RCVBUF, socket.SO_SNDBUF]:
    s.setsockopt(socket.SOL_SOCKET, opt, 16777216)
    print(f'requested=16777216 option={opt} actual={s.getsockopt(socket.SOL_SOCKET, opt)}')
s.close()
