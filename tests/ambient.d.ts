declare module 'react-test-renderer' {
  import type { ReactNode } from 'react'

  export interface ReactTestRenderer {
    unmount(): void
    toJSON(): unknown
  }

  export function create(element: ReactNode, options?: {createNodeMock?: (element: {type: unknown}) => unknown}): ReactTestRenderer
  export function act(callback: () => void | Promise<void>): Promise<void>
}
