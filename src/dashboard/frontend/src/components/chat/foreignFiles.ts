// The paths in this conversation belong to another computer (PAN-7858): a shared
// session of a guest, or a conversation of a linked machine. The same path on this
// computer is another file, so a click must not offer to open it.
import { createContext } from 'react'

export const ForeignFilesContext = createContext(false)
