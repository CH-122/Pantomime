/**
 * 页面级叠层（document 上的 fixed 节点互相比较）。
 * Widget 挂载宿主必须高于光标/操作框，否则后插入的光标会盖住整块对话窗
 *（Shadow 内再高的 z-index 也压不过宿主同级兄弟）。
 */
export const Z_WIDGET_HOST = '2147483647';
export const Z_CURSOR = '2147483645';
export const Z_CURSOR_GHOST = '2147483644';
/** 操作描边 + 宿主交互锁（须低于 Widget，高于页面） */
export const Z_FOCUS_FRAME = '2147483643';
