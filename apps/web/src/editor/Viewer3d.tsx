import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

/**
 * A 3D model to turn round (drag), zoom (pinch / scroll) and pan: three.js,
 * loaded only when a model is opened in 3D. Rendered only while something
 * moves, and everything is freed when it closes.
 */
export function Viewer3d({ url }: { url: string }) {
  const box = useRef<HTMLDivElement | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    } catch {
      setError('This device can’t show 3D here (no WebGL). The picture and the files still work.')
      return
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    el.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.6))
    const sun = new THREE.DirectionalLight(0xffffff, 1.6)
    sun.position.set(1, 2, 1.5)
    scene.add(sun)
    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100_000)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    // In a note the model's block can be dragged to move it (ProseMirror: draggable). Pressing on the
    // model must turn it, not pick up the block. A native drag would also swallow the pointerup, so
    // the model kept turning after letting go until the next click. While a button is down on the
    // model, the blocks around it aren't draggable, and a drag that starts anyway is cancelled.
    const canvas = renderer.domElement
    canvas.draggable = false
    let held: HTMLElement[] = []
    const release = () => {
      held.forEach((x) => x.setAttribute('draggable', 'true'))
      held = []
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', release, true)
    }
    const press = () => {
      release()
      for (let x = el.parentElement; x; x = x.parentElement) {
        if (x.getAttribute('draggable') === 'true') {
          x.setAttribute('draggable', 'false')
          held.push(x)
        }
        if (x.classList.contains('ProseMirror')) break
      }
      window.addEventListener('pointerup', release, true)
      window.addEventListener('pointercancel', release, true)
    }
    const noDrag = (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
    }
    canvas.addEventListener('pointerdown', press, true)
    el.addEventListener('dragstart', noDrag)
    let frame = 0
    let disposed = false
    const draw = () => {
      frame = 0
      if (disposed) return
      if (controls.update()) frame = requestAnimationFrame(draw)
      renderer.render(scene, camera)
    }
    const redraw = () => {
      if (!frame) frame = requestAnimationFrame(draw)
    }
    controls.addEventListener('change', redraw)
    const size = () => {
      const w = el.clientWidth || 300
      const h = Math.round(Math.min(w * 0.75, 480))
      renderer.setSize(w, h)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      redraw()
    }
    const ro = new ResizeObserver(size)
    ro.observe(el)
    size()
    let model: THREE.Object3D | null = null
    new GLTFLoader().load(
      url,
      (gltf) => {
        if (disposed) return
        model = gltf.scene
        // centred, and the camera back far enough to see all of it
        const b = new THREE.Box3().setFromObject(model)
        const c = b.getCenter(new THREE.Vector3())
        const r = b.getSize(new THREE.Vector3()).length() / 2 || 1
        model.position.sub(c)
        scene.add(model)
        camera.position.set(r * 1.6, r * 1.2, r * 2)
        camera.near = r / 100
        camera.far = r * 100
        camera.updateProjectionMatrix()
        controls.target.set(0, 0, 0)
        redraw()
      },
      undefined,
      () => setError('Couldn’t open the model.'),
    )
    return () => {
      disposed = true
      if (frame) cancelAnimationFrame(frame)
      ro.disconnect()
      controls.dispose()
      release()
      canvas.removeEventListener('pointerdown', press, true)
      el.removeEventListener('dragstart', noDrag)
      model?.traverse((o) => {
        const m = o as THREE.Mesh
        m.geometry?.dispose()
        const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : []
        mats.forEach((x) => x.dispose())
      })
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [url])

  return (
    <div className="model3d-viewer" ref={box}>
      {error && <p className="model3d-error">{error}</p>}
    </div>
  )
}
